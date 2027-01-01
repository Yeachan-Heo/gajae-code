//! Loopback WebSocket server for the Gajae-Code SDK.
//!
//! Owns the network surface: a per-session `ws://127.0.0.1:<port>` endpoint
//! with token auth, a connection registry, fan-out broadcast, replay of the
//! buffered ask to late clients, and reply routing into the [`ActionRegistry`].
//!
//! Lifecycle matches the planned N-API contract:
//! - [`start`] binds the loopback socket and returns the **bound** address
//!   before resolving; the accept loop runs in the background and is never
//!   awaited by the caller.
//! - [`ServerHandle::stop`] is idempotent: it cancels the accept loop and all
//!   per-connection tasks and may be called any number of times.

use std::{
	collections::{HashMap, HashSet},
	fmt::Write as _,
	net::{IpAddr, Ipv4Addr, SocketAddr},
	path::PathBuf,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
	},
	time::{Duration, Instant},
};

use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{
	net::{TcpListener, TcpStream},
	sync::{Mutex as AsyncMutex, broadcast, mpsc, oneshot},
	task::{JoinHandle, JoinSet},
	time::{sleep, timeout},
};
use tokio_tungstenite::tungstenite::{
	Error, Message,
	handshake::server::{ErrorResponse, Request, Response},
	http::StatusCode,
	protocol::{CloseFrame, WebSocketConfig, frame::coding::CloseCode},
};
use tokio_util::sync::CancellationToken;

use crate::{
	actions::{
		ActionIdentity, ActionRegistrationError, ActionRegistry, ClaimOutcome, ReplyOutcome,
		RetireIfUnclaimed,
	},
	discovery::EndpointRecord,
	protocol::{
		ActionKind, ActionNeeded, ActionUnavailable, ActionUnavailableReason, AskSelectedAckCancel,
		AskSelectedAckCancelReason, AskSelectedAckFailedReason, AskSelectedAckOutcome,
		AskSelectedAckRequest, AskSelectedAckUnknownReason, ClientMessage, PROTOCOL_VERSION, Pong,
		RejectReason, ReplyAnswer, ReplyRejected, ServerHello, ServerMessage, SessionReady,
		WorkflowGateActionNeeded, WorkflowGateWireDiscriminator, capabilities,
		serialize_workflow_gate_action_needed,
	},
	query::{REQUEST_FRAME_BYTES, RESPONSE_CEILING_BYTES},
};

/// Server-side provider credential set accepted as proof of provider
/// provenance for human-blocked ask replies.
#[derive(Clone)]
struct ProviderHumanReplyCredentials {
	credentials: Vec<String>,
	/// Monotonic generation incremented on every credential-set replacement.
	/// Proofs verified under an older generation cannot be installed later.
	generation:  u64,
}

impl std::fmt::Debug for ProviderHumanReplyCredentials {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("ProviderHumanReplyCredentials")
			.field("credentials", &"<redacted>")
			.field("generation", &self.generation)
			.finish()
	}
}

/// Proof verified against one credential-set generation, awaiting installation
/// on its connection.
#[derive(Clone, Debug, PartialEq, Eq)]
struct VerifiedProviderProof {
	credential: String,
	generation: u64,
}

fn provider_human_reply_proof(
	credential: &str,
	token: &str,
	connection_id: &str,
) -> Option<String> {
	let mut mac = Hmac::<Sha256>::new_from_slice(credential.as_bytes()).ok()?;
	mac.update(PROVIDER_HUMAN_REPLY_PROOF_DOMAIN.as_bytes());
	mac.update(b"\0");
	mac.update(token.as_bytes());
	mac.update(b"\0");
	mac.update(connection_id.as_bytes());
	let mut expected = String::with_capacity(64);
	for byte in mac.finalize().into_bytes() {
		let _ = write!(expected, "{byte:02x}");
	}
	Some(expected)
}

impl ProviderHumanReplyCredentials {
	fn new(credentials: impl IntoIterator<Item = String>) -> Self {
		Self {
			credentials: credentials
				.into_iter()
				.filter(|credential| !credential.is_empty())
				.collect(),
			generation:  0,
		}
	}

	fn matching_credential(&self, token: &str, connection_id: &str, proof: &str) -> Option<String> {
		self.credentials.iter().find_map(|credential| {
			provider_human_reply_proof(credential, token, connection_id)
				.is_some_and(|expected| tokens_match(&expected, proof))
				.then(|| credential.clone())
		})
	}

	fn verify_proof(
		&self,
		token: &str,
		connection_id: &str,
		proof: &str,
	) -> Option<VerifiedProviderProof> {
		self
			.matching_credential(token, connection_id, proof)
			.map(|credential| VerifiedProviderProof { credential, generation: self.generation })
	}

	fn contains(&self, credential: &str) -> bool {
		self
			.credentials
			.iter()
			.any(|candidate| candidate == credential)
	}
}

/// Configuration for a per-session notification server.
#[derive(Debug)]
pub struct ServerConfig {
	/// The session this endpoint belongs to.
	pub session_id:         String,
	/// The per-session token clients must present (as `?token=` on connect).
	pub token:              String,
	/// Bind host. Defaults to loopback via [`ServerConfig::new`].
	pub host:               IpAddr,
	/// Bind port. `0` selects an ephemeral port; the bound port is read back.
	pub port:               u16,
	/// Whether an SDK workflow-gate resolver is available for ask round-trips.
	/// When `false`, asks are notify-only and replies are rejected.
	pub resolver_available: bool,
	/// Optional GJC state root. When set, the server writes/removes the endpoint
	/// discovery file at `<state_root>/sdk/<session_id>.json`.
	pub state_root:         Option<PathBuf>,
	/// When `true`, accepted client replies are forwarded to the host (via
	/// [`ServerHandle::take_reply_receiver`]) instead of resolving internally,
	/// so the host resolves the real gate then calls
	/// [`ServerHandle::resolve_client`].
	pub forward_replies:    bool,
	/// Enable only when the host handles fenced release and durable
	/// checkpointing.
	pub idle_release_v1:    bool,
	/// Provider credentials accepted as server-side proof of provider
	/// provenance for human-blocked ask replies. Empty disables provider
	/// replies.
	provider_credentials:   ProviderHumanReplyCredentials,
}

impl ServerConfig {
	/// Loopback config with an ephemeral port.
	#[must_use]
	pub fn new(session_id: impl Into<String>, token: impl Into<String>) -> Self {
		Self {
			session_id:           session_id.into(),
			token:                token.into(),
			host:                 IpAddr::V4(Ipv4Addr::LOCALHOST),
			port:                 0,
			resolver_available:   true,
			state_root:           None,
			forward_replies:      false,
			idle_release_v1:      false,
			provider_credentials: ProviderHumanReplyCredentials::new([]),
		}
	}

	/// Configure provider credentials accepted as server-side proof of provider
	/// provenance for human-blocked ask replies.
	pub fn set_provider_human_reply_credentials(&mut self, credentials: Vec<String>) {
		self.provider_credentials = ProviderHumanReplyCredentials::new(credentials);
	}
}

/// Bounded time a connection may defer controlled delivery while it advertises
/// its capabilities.
const CLIENT_HELLO_GRACE: Duration = Duration::from_secs(1);

/// Maximum concurrent TCP connections still completing token-authenticated
/// WebSocket admission.
const PREAUTH_HANDSHAKE_TASKS: usize = 16;

/// Maximum time an accepted TCP connection may take to complete WebSocket
/// admission.
const HANDSHAKE_DEADLINE: Duration = Duration::from_secs(2);

/// Delay before retrying a listener after a transient accept failure. In
/// particular, this prevents an `EMFILE`/`ENFILE` loop from starving
/// handshake and connection cleanup.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(10);

/// Grace period for connection tasks to observe server cancellation before
/// forced abort.
const CONNECTION_JOIN_GRACE: Duration = Duration::from_secs(1);

/// Maximum host-directed frames waiting behind one connection writer. This
/// matches the positioned-event replay ring: once a subscriber falls farther
/// behind, rejecting new best-effort live sends keeps memory bounded and lets
/// replay report the authoritative sequence gap instead of buffering forever.
const MAX_QUEUED_DIRECTED_FRAMES: usize = 256;

/// Diagnostic frame kind used when the response ceiling rejects input before
/// parsing can safely inspect its envelope.
const OVERSIZED_DIRECTED_FRAME_KIND: &str = "oversized";

const PROVIDER_HUMAN_REPLY_PROOF_DOMAIN: &str = "gjc-provider-human-reply-v1";

/// Commands serialized through the owning connection task.
#[derive(Debug)]
enum DirectCommand {
	Deliver(Arc<ServerMessage>, Option<oneshot::Sender<bool>>),
	DirectedFrame {
		json:                  String,
		connection_generation: String,
		required_capabilities: RequiredCapabilities,
	},
	/// A prerequisite and its dependent frames reserved and enqueued as one
	/// connection-generation-bound writer command.
	DirectedFrameBatch {
		frames:                Vec<(String, RequiredCapabilities)>,
		connection_generation: String,
	},
	ReevaluateAsk,
}

#[derive(Debug, Default, Clone, Copy)]
struct RequiredCapabilities {
	tool_activity:  bool,
	awaiting_input: bool,
}

impl RequiredCapabilities {
	const fn is_empty(self) -> bool {
		!self.tool_activity && !self.awaiting_input
	}

	fn from_kind(kind: &str) -> Self {
		Self {
			tool_activity:  matches!(kind, "tool_activity" | "reasoning_summary"),
			awaiting_input: kind == "awaiting_input",
		}
	}

	fn allows(self, advertised: &[String]) -> bool {
		(!self.tool_activity
			|| advertised
				.iter()
				.any(|cap| cap == capabilities::TOOL_ACTIVITY_V1))
			&& (!self.awaiting_input
				|| advertised
					.iter()
					.any(|cap| cap == capabilities::AWAITING_INPUT_V1))
	}
}

fn required_capabilities_for_message(message: &ServerMessage) -> RequiredCapabilities {
	match message {
		ServerMessage::ToolActivity(_) | ServerMessage::ReasoningSummary(_) => {
			RequiredCapabilities::from_kind("tool_activity")
		},
		ServerMessage::AwaitingInput(_) => RequiredCapabilities::from_kind("awaiting_input"),
		_ => RequiredCapabilities::default(),
	}
}

fn may_deliver_message(state: &ServerState, connection_id: &str, message: &ServerMessage) -> bool {
	let required = required_capabilities_for_message(message);
	required.is_empty()
		|| state
			.connections
			.lock()
			.get(connection_id)
			.is_some_and(|connection| required.allows(&connection.capabilities))
}

fn reserve_directed_frame(counter: &AtomicUsize) -> bool {
	reserve_directed_frames(counter, 1)
}

fn reserve_directed_frames(counter: &AtomicUsize, count: usize) -> bool {
	counter
		.try_update(Ordering::Relaxed, Ordering::Relaxed, |queued| {
			queued
				.checked_add(count)
				.filter(|next| *next <= MAX_QUEUED_DIRECTED_FRAMES)
		})
		.is_ok()
}

fn release_directed_frame(counter: &AtomicUsize) {
	release_directed_frames(counter, 1);
}

fn release_directed_frames(counter: &AtomicUsize, count: usize) {
	let queued = counter.fetch_sub(count, Ordering::Relaxed);
	debug_assert!(queued >= count, "directed-frame reservation underflow");
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectedDeliveryReceipt {
	connection_id:       String,
	generation:          String,
	prerequisite_digest: Vec<u8>,
	mac:                 Vec<u8>,
}

/// Result of scheduling a prerequisite and its dependent idle on exact writer
/// generations.
///
/// These states deliberately distinguish an empty audience from
/// transport rejection rather than collapsing both into a boolean.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DependentIdleDeliveryStatus {
	Queued,
	NoRecipients,
	Rejected,
	Partial,
}

/// Observable scheduling counts for dependent idle delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DependentIdleDeliveryOutcome {
	pub status:          DependentIdleDeliveryStatus,
	pub recipient_count: usize,
	pub queued_count:    usize,
}

fn prepare_direct_ack(state: &ServerState, message: &ServerMessage) -> bool {
	let ServerMessage::AskSelectedAckRequest(request) = message else {
		return true;
	};
	state.acks.lock().begin_dispatch(request.request_id())
}

/// Rewrite every unpaired UTF-16 surrogate escape (`\uD800`–`\uDFFF`) inside
/// JSON string literals to `\uFFFD`.
///
/// Host frames are produced by JavaScript, whose strings are UTF-16 and may
/// legitimately hold an unpaired surrogate, for example a streamed tool-call
/// argument cut between the two halves of an astral character. `JSON.stringify`
/// emits such a code unit as a `\uDxxx` escape. That is valid RFC 8259 JSON,
/// but a Rust `String` cannot represent it, so `serde_json` rejects the whole
/// frame and a single emoji fragment used to turn an ordinary progress frame
/// into `invalid_frame`. The substitution is the one
/// `String.prototype.toWellFormed` performs, so every client receives
/// well-formed text, and it replaces four ASCII hex digits with four ASCII hex
/// digits: the byte length is unchanged and the frame ceiling verdict is the
/// one the producer computed.
///
/// Input that is not otherwise valid JSON is returned with the same rewrite
/// applied and still fails the subsequent parse.
#[must_use]
pub fn replace_lone_surrogate_escapes(json: String) -> String {
	fn hex_escape(bytes: &[u8], at: usize) -> Option<u16> {
		bytes.get(at..at + 4)?.iter().try_fold(0u16, |unit, digit| {
			let value = char::from(*digit).to_digit(16)?;
			Some(unit << 4 | value as u16)
		})
	}
	let bytes = json.as_bytes();
	let mut lone = Vec::new();
	let mut in_string = false;
	let mut index = 0;
	while index < bytes.len() {
		match bytes[index] {
			b'"' => {
				in_string = !in_string;
				index += 1;
			},
			b'\\' if in_string => {
				if bytes.get(index + 1) != Some(&b'u') {
					index += 2;
					continue;
				}
				let Some(unit) = hex_escape(bytes, index + 2) else {
					index += 2;
					continue;
				};
				if (0xd800..=0xdbff).contains(&unit)
					&& bytes.get(index + 6..index + 8) == Some(b"\\u".as_slice())
					&& hex_escape(bytes, index + 8).is_some_and(|low| (0xdc00..=0xdfff).contains(&low))
				{
					index += 12;
					continue;
				}
				if (0xd800..=0xdfff).contains(&unit) {
					lone.push(index + 2);
				}
				index += 6;
			},
			_ => index += 1,
		}
	}
	if lone.is_empty() {
		return json;
	}
	let mut bytes = json.into_bytes();
	for at in lone {
		bytes[at..at + 4].copy_from_slice(b"fffd");
	}
	String::from_utf8(bytes)
		.expect("replacing ASCII hex digits with ASCII hex digits preserves UTF-8")
}

/// Extract a safe protocol kind for diagnostics without retaining payload data.
fn directed_frame_kind(json: &str) -> String {
	let Some(value) = serde_json::from_str::<serde_json::Value>(json).ok() else {
		return "invalid".to_owned();
	};
	let Some(kind) = value
		.as_object()
		.and_then(|object| object.get("type"))
		.and_then(serde_json::Value::as_str)
	else {
		return "unknown".to_owned();
	};
	if kind.is_empty()
		|| kind.len() > 64
		|| !kind
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
	{
		return "invalid".to_owned();
	}
	kind.to_owned()
}

fn valid_parent_capability_verify_result(frame: &serde_json::Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	if !["id", "nonce", "epoch"]
		.iter()
		.all(|key| frame.get(key).is_some_and(serde_json::Value::is_string))
	{
		return false;
	}
	if object.contains_key("error") {
		return frame.get("error").and_then(serde_json::Value::as_str)
			== Some("unsupported_project_plugin_policy")
			&& frame.get("ok").and_then(serde_json::Value::as_bool) == Some(false)
			&& !object.contains_key("context")
			&& only_keys(frame, &["type", "id", "ok", "nonce", "epoch", "error"]);
	}
	only_keys(frame, &["type", "id", "ok", "nonce", "epoch", "context"])
		&& frame.get("ok").is_some_and(serde_json::Value::is_boolean)
		&& frame.get("context").is_none_or(valid_inherited_context)
}

/// Validate the host-to-client directed envelope before it enters a connection
/// writer. The host can only direct typed v3 envelopes; raw WebSocket text is
/// deliberately not an escape hatch around transport policy.
fn validate_directed_frame(json: String) -> Option<(String, RequiredCapabilities)> {
	if json.len() > RESPONSE_CEILING_BYTES {
		return None;
	}
	let frame: serde_json::Value = serde_json::from_str(&json).ok()?;
	let object = frame.as_object()?;
	let frame_type = object.get("type").and_then(serde_json::Value::as_str);
	match frame_type {
		Some("inherited_context_install" | "parent_capability_verify") => return None,
		Some("inherited_context_install_result")
			if (!only_keys(&frame, &["type", "id", "ok"])
				|| !frame.get("id").is_some_and(serde_json::Value::is_string)
				|| !frame.get("ok").is_some_and(serde_json::Value::is_boolean)) =>
		{
			return None;
		},
		Some("parent_capability_verify_result") if !valid_parent_capability_verify_result(&frame) => {
			return None;
		},
		_ => {},
	}
	if frame_type == Some("event") && is_private_event(&frame) {
		return None;
	}
	if frame_type != Some("event_replay_result") {
		return Some((
			json,
			frame_type
				.map(RequiredCapabilities::from_kind)
				.unwrap_or_default(),
		));
	}
	if !object.get("id").is_some_and(serde_json::Value::is_string)
		|| !object.get("ok").is_some_and(serde_json::Value::is_boolean)
		|| !object
			.get("generation")
			.is_some_and(serde_json::Value::is_u64)
		|| !object.get("lastSeq").is_some_and(serde_json::Value::is_u64)
	{
		return None;
	}
	let events = object.get("events")?.as_array()?;
	if !events.iter().all(|event| {
		if is_private_event(event) {
			return false;
		}
		event.as_object().is_some_and(|event| {
			if event.get("type").and_then(serde_json::Value::as_str) != Some("event") {
				return false;
			}
			let canonical = event
				.get("generation")
				.is_some_and(serde_json::Value::is_u64)
				&& event.get("seq").is_some_and(serde_json::Value::is_u64);
			let legacy = event.get("name").is_some_and(serde_json::Value::is_string)
				&& event
					.get("payload")
					.is_some_and(serde_json::Value::is_object);
			canonical || legacy
		})
	}) {
		return None;
	}
	let required_capabilities =
		events
			.iter()
			.fold(RequiredCapabilities::default(), |mut required, event| {
				let event = event.as_object();
				let kind = event
					.and_then(|event| event.get("kind"))
					.and_then(serde_json::Value::as_str);
				let name = event
					.and_then(|event| event.get("name"))
					.and_then(serde_json::Value::as_str);
				let payload_type = event
					.and_then(|event| event.get("payload"))
					.and_then(serde_json::Value::as_object)
					.and_then(|payload| payload.get("type"))
					.and_then(serde_json::Value::as_str);
				for kind in [kind, name, payload_type].into_iter().flatten() {
					let frame = RequiredCapabilities::from_kind(kind);
					required.tool_activity |= frame.tool_activity;
					required.awaiting_input |= frame.awaiting_input;
				}
				required
			});
	Some((json, required_capabilities))
}

fn may_deliver_directed_frame(
	state: &ServerState,
	connection_id: &str,
	connection_generation: &str,
	required_capabilities: RequiredCapabilities,
) -> bool {
	state
		.connections
		.lock()
		.get(connection_id)
		.is_some_and(|connection| {
			connection.generation == connection_generation
				&& required_capabilities.allows(&connection.capabilities)
		})
}

fn directed_delivery_receipt_mac(
	connection_id: &str,
	generation: &str,
	prerequisite_digest: &[u8],
	server_token: &[u8],
) -> Vec<u8> {
	let mut mac = Hmac::<Sha256>::new_from_slice(server_token)
		.expect("HMAC-SHA256 accepts server tokens of every length");
	mac.update(b"gjc-directed-delivery-receipt-v1\0");
	mac.update(connection_id.as_bytes());
	mac.update(b"\0");
	mac.update(generation.as_bytes());
	mac.update(b"\0");
	mac.update(prerequisite_digest);
	mac.finalize().into_bytes().to_vec()
}

fn write_canonical_json(value: &serde_json::Value, output: &mut Vec<u8>) {
	match value {
		serde_json::Value::Null => output.extend_from_slice(b"null"),
		serde_json::Value::Bool(value) => {
			output.extend_from_slice(if *value { b"true" } else { b"false" });
		},
		serde_json::Value::Number(value) => output.extend_from_slice(value.to_string().as_bytes()),
		serde_json::Value::String(value) => output.extend_from_slice(
			serde_json::to_string(value)
				.expect("JSON strings are serializable")
				.as_bytes(),
		),
		serde_json::Value::Array(values) => {
			output.push(b'[');
			for (index, value) in values.iter().enumerate() {
				if index != 0 {
					output.push(b',');
				}
				write_canonical_json(value, output);
			}
			output.push(b']');
		},
		serde_json::Value::Object(values) => {
			output.push(b'{');
			let mut keys = values.keys().collect::<Vec<_>>();
			keys.sort_unstable();
			for (index, key) in keys.into_iter().enumerate() {
				if index != 0 {
					output.push(b',');
				}
				output.extend_from_slice(
					serde_json::to_string(key)
						.expect("JSON object keys are serializable")
						.as_bytes(),
				);
				output.push(b':');
				write_canonical_json(&values[key], output);
			}
			output.push(b'}');
		},
	}
}

/// Hash the semantic prerequisite carried by a directed frame. Positioned
/// identity events bind to their raw identity payload so the receipt can be
/// checked against the raw fallback passed to `queue_idle_after_directed`.
/// Every other frame binds to its complete canonical JSON value and therefore
/// cannot stand in for an identity prerequisite.
fn directed_prerequisite_digest(json: &str) -> Option<Vec<u8>> {
	let frame: serde_json::Value = serde_json::from_str(json).ok()?;
	let binding = frame.as_object().and_then(|object| {
		let positioned_identity = object.get("type").and_then(serde_json::Value::as_str)
			== Some("event")
			&& object.get("kind").and_then(serde_json::Value::as_str) == Some("identity_header")
			&& object
				.get("payload")
				.and_then(serde_json::Value::as_object)
				.and_then(|payload| payload.get("type"))
				.and_then(serde_json::Value::as_str)
				== Some("identity_header");
		if positioned_identity {
			object.get("payload")
		} else {
			None
		}
	});
	let mut canonical = Vec::new();
	write_canonical_json(binding.unwrap_or(&frame), &mut canonical);
	Some(Sha256::digest(&canonical).to_vec())
}

fn sign_directed_delivery_receipt(
	connection_id: String,
	generation: String,
	prerequisite_digest: Vec<u8>,
	server_token: &[u8],
) -> String {
	let mac = directed_delivery_receipt_mac(
		&connection_id,
		&generation,
		&prerequisite_digest,
		server_token,
	);
	serde_json::to_string(&DirectedDeliveryReceipt {
		connection_id,
		generation,
		prerequisite_digest,
		mac,
	})
	.expect("directed delivery receipts contain only serializable strings and bytes")
}

fn verify_directed_delivery_receipt(
	receipt: &str,
	server_token: &[u8],
) -> Option<(String, String, Vec<u8>)> {
	let receipt: DirectedDeliveryReceipt = serde_json::from_str(receipt).ok()?;
	let mut mac = Hmac::<Sha256>::new_from_slice(server_token)
		.expect("HMAC-SHA256 accepts server tokens of every length");
	mac.update(b"gjc-directed-delivery-receipt-v1\0");
	mac.update(receipt.connection_id.as_bytes());
	mac.update(b"\0");
	mac.update(receipt.generation.as_bytes());
	mac.update(b"\0");
	mac.update(&receipt.prerequisite_digest);
	mac.verify_slice(&receipt.mac)
		.ok()
		.map(|()| (receipt.connection_id, receipt.generation, receipt.prerequisite_digest))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Negotiation {
	AwaitingHello,
	TimedOut,
	Negotiated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Presentation {
	Unavailable,
	Full,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Delivered {
	identity:     ActionIdentity,
	presentation: Presentation,
}

#[derive(Debug, Clone)]
struct Connection {
	generation:             String,
	capabilities:           Vec<String>,
	negotiation:            Negotiation,
	delivered:              Option<Delivered>,
	provider_credential:    Option<String>,
	queued_directed_frames: Arc<AtomicUsize>,
	tx:                     mpsc::UnboundedSender<DirectCommand>,
}

/// A rejected workflow-gate registration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkflowGateRegistrationError {
	/// Durable workflow-gate correlation cannot be empty.
	EmptyWorkflowGateId,
	/// The generic action id was already registered during this server's
	/// lifetime.
	ActionIdAlreadyRegistered,
	/// The generic action id is already bound to a distinct correlated wire
	/// presentation.
	CorrelatedPresentationCollision,
}

impl std::fmt::Display for WorkflowGateRegistrationError {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::EmptyWorkflowGateId => formatter.write_str("workflow gate id must be nonempty"),
			Self::ActionIdAlreadyRegistered => formatter.write_str("action id is already registered"),
			Self::CorrelatedPresentationCollision => {
				formatter.write_str("action id is bound to a distinct correlated wire presentation")
			},
		}
	}
}

impl std::error::Error for WorkflowGateRegistrationError {}

/// Error returned when a caller attempts to broadcast an action through the
/// generic frame API instead of the action lifecycle APIs.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushFrameError {
	ActionNeededProhibited,
	DependentIdleInvalid,
	DependentPrerequisiteInvalid,
	DependentSessionMismatch,
	DeliveryReceiptInvalid,
}

impl std::fmt::Display for PushFrameError {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::ActionNeededProhibited => {
				formatter.write_str("ActionNeeded must be sent with register_ask or note_idle")
			},
			Self::DependentIdleInvalid => formatter
				.write_str("dependent delivery requires an idle ActionNeeded without reply controls"),
			Self::DependentPrerequisiteInvalid => {
				formatter.write_str("dependent idle delivery requires an identity_header prerequisite")
			},
			Self::DependentSessionMismatch => formatter
				.write_str("dependent idle and identity prerequisite must name the same session"),
			Self::DeliveryReceiptInvalid => {
				formatter.write_str("directed delivery receipt is invalid or belongs to another server")
			},
		}
	}
}

impl std::error::Error for PushFrameError {}

/// Cause of a rejected directed frame delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectedDeliveryErrorKind {
	/// The connection id is not currently registered, or its writer is closed.
	ConnectionUnavailable,
	/// The JSON envelope does not satisfy the directed-frame protocol shape.
	InvalidFrame,
	/// The serialized envelope exceeds the response frame ceiling.
	OversizedFrame,
	/// The connection has not negotiated the capability required by the frame.
	Unauthorized,
	/// The connection's bounded writer queue has reached its capacity.
	WriterBacklogFull,
}

impl std::fmt::Display for DirectedDeliveryErrorKind {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		let name = match self {
			Self::ConnectionUnavailable => "connection_unavailable",
			Self::InvalidFrame => "invalid_frame",
			Self::OversizedFrame => "oversized_frame",
			Self::Unauthorized => "unauthorized",
			Self::WriterBacklogFull => "writer_backlog_full",
		};
		formatter.write_str(name)
	}
}

/// Context-rich rejection of a directed frame before it reaches a client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectedDeliveryError {
	/// The session whose endpoint rejected the frame.
	pub session_id:    String,
	/// The requested destination connection id.
	pub connection_id: String,
	/// Safe protocol kind extracted from the envelope, or a bounded sentinel
	/// when the response ceiling rejects input before envelope parsing.
	pub frame_kind:    String,
	/// Serialized frame size in bytes.
	pub frame_bytes:   usize,
	/// Queue depth when the writer backlog was full.
	pub backlog_depth: Option<usize>,
	/// Why the frame was rejected.
	pub kind:          DirectedDeliveryErrorKind,
}

impl std::fmt::Display for DirectedDeliveryError {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(
			formatter,
			"sdk directed delivery rejected: cause={} sessionId={} connectionId={} frameKind={} \
			 frameBytes={}",
			self.kind, self.session_id, self.connection_id, self.frame_kind, self.frame_bytes,
		)?;
		if let Some(depth) = self.backlog_depth {
			write!(formatter, " backlogDepth={depth} backlogLimit={MAX_QUEUED_DIRECTED_FRAMES}")?;
		}
		Ok(())
	}
}

impl std::error::Error for DirectedDeliveryError {}

type AckOrigin = (String, String);
type FinishedAck = (String, Option<AckOrigin>, bool);

type AckFinish = (AskSelectedAckOutcome, Option<FinishedAck>);

#[derive(Debug)]
struct AckPending {
	commit_key: String,
	origin:     Option<AckOrigin>,
	dispatched: bool,
	waiter:     oneshot::Sender<AskSelectedAckOutcome>,
}

#[derive(Debug, Default)]
struct AckRegistry {
	pending:   HashMap<String, AckPending>,
	commits:   HashMap<String, String>,
	terminal:  HashMap<String, (AskSelectedAckOutcome, Instant)>,
	completed: HashMap<String, (String, AskSelectedAckOutcome, Instant)>,
}

impl AckRegistry {
	fn prune(&mut self) {
		self
			.terminal
			.retain(|_, (_, at)| at.elapsed() < Duration::from_mins(1));
		self
			.completed
			.retain(|_, (_, _, at)| at.elapsed() < Duration::from_mins(1));
	}

	fn finish(&mut self, request_id: &str, outcome: AskSelectedAckOutcome) -> AckFinish {
		let Some(pending) = self.pending.remove(request_id) else {
			let actual = self
				.completed
				.get(request_id)
				.map_or(outcome, |(_, outcome, _)| outcome.clone());
			return (actual, None);
		};
		self.commits.remove(&pending.commit_key);
		self
			.terminal
			.insert(pending.commit_key.clone(), (outcome.clone(), Instant::now()));
		self.completed.insert(
			request_id.to_owned(),
			(pending.commit_key.clone(), outcome.clone(), Instant::now()),
		);
		let finished = (pending.commit_key, pending.origin, pending.dispatched);
		let _ = pending.waiter.send(outcome.clone());
		(outcome, Some(finished))
	}

	fn cancel(
		&mut self,
		request_id: &str,
		commit_key: &str,
		outcome: AskSelectedAckOutcome,
	) -> AckFinish {
		if let Some((completed_commit, completed_outcome, _)) = self.completed.get(request_id) {
			return if completed_commit == commit_key {
				(completed_outcome.clone(), None)
			} else {
				(outcome, None)
			};
		}
		if self
			.pending
			.get(request_id)
			.is_none_or(|pending| pending.commit_key != commit_key)
		{
			return (outcome, None);
		}
		self.finish(request_id, outcome)
	}

	fn begin_dispatch(&mut self, request_id: &str) -> bool {
		let Some(pending) = self.pending.get_mut(request_id) else {
			return false;
		};
		pending.dispatched = true;
		true
	}

	fn settle_result(
		&mut self,
		connection_id: &str,
		generation: &str,
		result: &crate::protocol::AskSelectedAckResult,
	) -> bool {
		let authorized = self.pending.get(&result.request_id).is_some_and(|pending| {
			pending.commit_key == result.commit_key
				&& pending.origin.as_ref() == Some(&(connection_id.to_owned(), generation.to_owned()))
		});
		if !authorized {
			return false;
		}
		self
			.finish(&result.request_id, result.outcome.clone())
			.1
			.is_some()
	}

	fn finish_disconnect(&mut self, request_id: &str) {
		let Some(pending) = self.pending.get(request_id) else {
			return;
		};
		let outcome = if pending.dispatched {
			AskSelectedAckOutcome::Unknown { reason: AskSelectedAckUnknownReason::OriginDisconnected }
		} else {
			AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::SessionClosed }
		};
		let _ = self.finish(request_id, outcome);
	}
}

/// A negotiated client capability set paired with its connection id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityUpdate {
	pub connection_id: String,
	pub capabilities:  Vec<String>,
}

#[derive(Debug)]
struct ServerState {
	token:                String,
	idle_release_v1:      bool,
	registry:             Mutex<ActionRegistry>,
	tx:                   broadcast::Sender<Arc<ServerMessage>>,
	resolver_available:   AtomicBool,
	/// Present in forward mode: accepted replies are sent here for the host.
	reply_tx:             Option<mpsc::UnboundedSender<crate::actions::ClaimedReply>>,
	/// Always present: authenticated inbound messages paired with the
	/// server-assigned connection identity that delivered them.
	inbound_tx:           mpsc::UnboundedSender<InboundMessage>,
	/// v3 frames, kept raw so the SDK host owns their protocol semantics.
	frame_tx:             mpsc::UnboundedSender<(String, String)>,
	frame_receiver_taken: AtomicBool,
	/// Negotiated capability snapshots for host-side per-connection policy.
	cap_tx:               mpsc::UnboundedSender<CapabilityUpdate>,
	/// Connection lifecycle notifications for provider lease cleanup.
	close_tx:             mpsc::UnboundedSender<String>,
	connections:          Mutex<HashMap<String, Connection>>,
	provider_credentials: Mutex<ProviderHumanReplyCredentials>,
	acks:                 Mutex<AckRegistry>,
	closing:              AtomicBool,
	/// Buffered last readiness frame, replayed to late-connecting clients so a
	/// lifecycle control client can wait for readiness deterministically.
	session_ready:        Mutex<Option<SessionReady>>,
	connection_sequence:  AtomicU64,
}

impl ServerState {
	fn verify_provider_proof(
		&self,
		connection_id: &str,
		proof: &str,
	) -> Option<VerifiedProviderProof> {
		self
			.provider_credentials
			.lock()
			.verify_proof(&self.token, connection_id, proof)
	}

	/// Install a previously verified proof only when it was verified against the
	/// current credential-set generation. Locks are ordered
	/// `provider_credentials` then `connections`, matching credential
	/// replacement.
	fn install_provider_attestation(
		&self,
		connection_id: &str,
		verified: &VerifiedProviderProof,
	) -> bool {
		let provider_credentials = self.provider_credentials.lock();
		if provider_credentials.generation != verified.generation
			|| !provider_credentials.contains(&verified.credential)
		{
			return false;
		}
		let mut connections = self.connections.lock();
		let Some(connection) = connections.get_mut(connection_id) else {
			return false;
		};
		connection.provider_credential = Some(verified.credential.clone());
		true
	}
}

struct ConnectionCleanup {
	state:         Arc<ServerState>,
	connection_id: String,
	generation:    String,
}

impl ConnectionCleanup {
	const fn new(state: Arc<ServerState>, connection_id: String, generation: String) -> Self {
		Self { state, connection_id, generation }
	}
}

impl Drop for ConnectionCleanup {
	fn drop(&mut self) {
		cleanup_connection(&self.state, &self.connection_id, &self.generation);
	}
}

fn cleanup_connection(state: &ServerState, connection_id: &str, generation: &str) {
	if state.connections.lock().remove(connection_id).is_none() {
		return;
	}
	let _ = state.close_tx.send(connection_id.to_owned());
	let mut acks = state.acks.lock();
	let ids: Vec<_> = acks
		.pending
		.iter()
		.filter(|(_, pending)| {
			pending
				.origin
				.as_ref()
				.is_some_and(|(origin_id, origin_generation)| {
					origin_id == connection_id && origin_generation == generation
				})
		})
		.map(|(id, _)| id.clone())
		.collect();
	for id in ids {
		acks.finish_disconnect(&id);
	}
}

/// An authenticated inbound message paired with its server-assigned connection
/// id.
#[derive(Debug)]
pub struct InboundMessage {
	pub connection_id: String,
	pub message:       ClientMessage,
}

pub type InboundReceiver = mpsc::UnboundedReceiver<InboundMessage>;
type FrameReceiver = mpsc::UnboundedReceiver<(String, String)>;
type CapabilityReceiver = mpsc::UnboundedReceiver<CapabilityUpdate>;

/// Handle to a running server. Dropping it does not stop the server; call
/// [`ServerHandle::stop`] (idempotent) for deterministic shutdown.
#[derive(Debug, Clone)]
pub struct ServerHandle {
	addr:          SocketAddr,
	state:         Arc<ServerState>,
	cancel:        CancellationToken,
	accept_task:   Arc<Mutex<Option<JoinHandle<()>>>>,
	shutdown_wait: Arc<AsyncMutex<()>>,
	session_id:    String,
	state_root:    Option<PathBuf>,
	reply_rx: Arc<Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<crate::actions::ClaimedReply>>>>,
	inbound_rx:    Arc<Mutex<Option<InboundReceiver>>>,
	frame_rx:      Arc<Mutex<Option<FrameReceiver>>>,
	capability_rx: Arc<Mutex<Option<CapabilityReceiver>>>,
	close_rx:      Arc<Mutex<Option<mpsc::UnboundedReceiver<String>>>>,
}

impl ServerHandle {
	/// The bound socket address (with the real port when `0` was requested).
	#[must_use]
	pub const fn addr(&self) -> SocketAddr {
		self.addr
	}

	/// The `ws://host:port` URL clients connect to (token passed as `?token=`).
	#[must_use]
	pub fn url(&self) -> String {
		format!("ws://{}", self.addr)
	}

	/// Replace provider credentials accepted for human-blocked ask replies while
	/// the server is running. Connections attested with a removed credential
	/// lose provider provenance and must re-attest against the current
	/// credential set.
	pub fn set_provider_human_reply_credentials(&self, credentials: Vec<String>) {
		let next = ProviderHumanReplyCredentials::new(credentials);
		let mut provider_credentials = self.state.provider_credentials.lock();
		let mut connections = self.state.connections.lock();
		for connection in connections.values_mut() {
			if connection
				.provider_credential
				.as_deref()
				.is_some_and(|credential| !next.contains(credential))
			{
				connection.provider_credential = None;
			}
		}
		let generation = provider_credentials
			.generation
			.checked_add(1)
			.expect("provider credential generation exhausted");
		*provider_credentials = ProviderHumanReplyCredentials { generation, ..next };
	}

	/// Register an `ask` action and queue a connection-local reevaluation for
	/// every client. Duplicate ids fail closed without reevaluating clients; use
	/// [`Self::try_register_ask`] to observe the typed failure.
	///
	/// `repliable` should be `true` only when the SDK workflow-gate resolver can
	/// actually answer the ask.
	pub fn register_ask(&self, needed: ActionNeeded, repliable: bool) {
		let _ = self.try_register_ask(needed, repliable);
	}

	/// Register an `ask`, returning an error when its id was used previously.
	pub fn try_register_ask(
		&self,
		needed: ActionNeeded,
		repliable: bool,
	) -> Result<(), ActionRegistrationError> {
		self.try_register_ask_with_provider_human_reply(needed, repliable, false)
	}

	pub fn try_register_ask_with_provider_human_reply(
		&self,
		needed: ActionNeeded,
		repliable: bool,
		requires_provider_human_reply: bool,
	) -> Result<(), ActionRegistrationError> {
		self
			.state
			.registry
			.lock()
			.try_register_ask_with_provider_human_reply(
				needed,
				repliable,
				requires_provider_human_reply,
			)?;
		self.reevaluate_asks();
		Ok(())
	}

	/// Register a correlated workflow-gate ask. The correlation is emitted only
	/// by the connection-local action presentation path and is replayable while
	/// this server remains live.
	///
	/// # Errors
	/// Returns a typed error without mutating the action registry when the
	/// workflow-gate id is empty or the action id has already been registered.
	pub fn register_workflow_gate_ask(
		&self,
		needed: ActionNeeded,
		workflow_gate_id: String,
		repliable: bool,
	) -> Result<(), WorkflowGateRegistrationError> {
		self.register_workflow_gate_ask_with_discriminator(
			needed,
			workflow_gate_id,
			WorkflowGateWireDiscriminator::ActionNeeded,
			repliable,
		)
	}

	pub fn register_workflow_gate_ask_with_provider_human_reply(
		&self,
		needed: ActionNeeded,
		workflow_gate_id: String,
		repliable: bool,
		requires_provider_human_reply: bool,
	) -> Result<(), WorkflowGateRegistrationError> {
		self.register_workflow_gate_ask_with_discriminator_and_provider(
			needed,
			workflow_gate_id,
			WorkflowGateWireDiscriminator::ActionNeeded,
			repliable,
			requires_provider_human_reply,
		)
	}

	pub(crate) fn register_workflow_gate_ask_with_discriminator(
		&self,
		needed: ActionNeeded,
		workflow_gate_id: String,
		wire_discriminator: WorkflowGateWireDiscriminator,
		repliable: bool,
	) -> Result<(), WorkflowGateRegistrationError> {
		self.register_workflow_gate_ask_with_discriminator_and_provider(
			needed,
			workflow_gate_id,
			wire_discriminator,
			repliable,
			false,
		)
	}

	pub(crate) fn register_workflow_gate_ask_with_discriminator_and_provider(
		&self,
		needed: ActionNeeded,
		workflow_gate_id: String,
		wire_discriminator: WorkflowGateWireDiscriminator,
		repliable: bool,
		requires_provider_human_reply: bool,
	) -> Result<(), WorkflowGateRegistrationError> {
		if workflow_gate_id.is_empty() {
			return Err(WorkflowGateRegistrationError::EmptyWorkflowGateId);
		}
		self
			.state
			.registry
			.lock()
			.try_register_workflow_gate_ask_with_discriminator_and_provider(
				needed,
				workflow_gate_id,
				wire_discriminator,
				repliable,
				requires_provider_human_reply,
			)
			.map_err(|error| match error {
				ActionRegistrationError::ActionIdAlreadyRegistered => {
					WorkflowGateRegistrationError::ActionIdAlreadyRegistered
				},
				ActionRegistrationError::CorrelatedPresentationCollision => {
					WorkflowGateRegistrationError::CorrelatedPresentationCollision
				},
			})?;
		self.reevaluate_asks();
		Ok(())
	}

	fn reevaluate_asks(&self) {
		let connections = self
			.state
			.connections
			.lock()
			.values()
			.map(|connection| connection.tx.clone())
			.collect::<Vec<_>>();
		for connection in connections {
			let _ = connection.send(DirectCommand::ReevaluateAsk);
		}
	}

	/// Read the current workflow correlation without exposing presentation
	/// delivery state, claims, receipts, or its private registration epoch.
	#[must_use]
	pub fn current_workflow_gate_ask(&self) -> Option<WorkflowGateActionNeeded> {
		self
			.state
			.registry
			.lock()
			.current_workflow_gate_ask()
			.map(|(workflow, _)| workflow)
	}

	/// Return the current exact presentation identity for in-process
	/// arbitration.
	#[must_use]
	pub fn current_identity(&self) -> Option<ActionIdentity> {
		self.state.registry.lock().current_identity()
	}

	/// Atomically terminalize an exact current presentation. The status proves
	/// whether the supplied private lease retired, was already terminal, was
	/// claimed, or is stale; only retirement broadcasts a local terminal frame.
	pub fn terminalize_if_current(&self, expected: &ActionIdentity) -> RetireIfUnclaimed {
		let outcome = self.state.registry.lock().retire_if_unclaimed(expected);
		if let RetireIfUnclaimed::Retired(resolved) = &outcome {
			let _ = self
				.state
				.tx
				.send(Arc::new(ServerMessage::ActionResolved(resolved.clone())));
		}
		outcome
	}

	/// Atomically retire an exact unclaimed presentation. Prefer
	/// [`Self::terminalize_if_current`] for typed terminal proof.
	pub fn retire_if_unclaimed(&self, expected: &ActionIdentity) -> RetireIfUnclaimed {
		self.terminalize_if_current(expected)
	}

	/// Broadcast an ephemeral idle ping (not buffered, not repliable).
	pub fn note_idle(&self, needed: ActionNeeded) {
		let msg = self.state.registry.lock().note_idle(needed);
		let _ = self
			.state
			.tx
			.send(Arc::new(ServerMessage::ActionNeeded(msg)));
	}

	/// Broadcast an ephemeral threaded-session frame. `ActionNeeded` frames are
	/// prohibited here: use [`ServerHandle::register_ask`] or
	/// [`ServerHandle::note_idle`] so ask delivery remains connection-specific.
	///
	/// Like [`ServerHandle::note_idle`] these frames are not buffered for
	/// replay.
	///
	/// # Errors
	/// Returns [`PushFrameError::ActionNeededProhibited`] for `ActionNeeded`.
	pub fn push_frame(&self, msg: ServerMessage) -> Result<(), PushFrameError> {
		if matches!(msg, ServerMessage::ActionNeeded(_)) {
			return Err(PushFrameError::ActionNeededProhibited);
		}
		let _ = self.state.tx.send(Arc::new(msg));
		Ok(())
	}

	/// Deliver one frame to every authenticated connection except the supplied
	/// connection ids. The excluded connections already received the same event
	/// through the positioned directed leg; targeting only the remainder keeps
	/// legacy raw subscribers compatible without presenting one semantic event
	/// twice to replay-attached clients. Returns whether at least one eligible
	/// connection transport accepted the frame.
	pub fn push_frame_excluding(
		&self,
		msg: ServerMessage,
		excluded_connection_ids: &[String],
	) -> Result<bool, PushFrameError> {
		if matches!(msg, ServerMessage::ActionNeeded(_)) {
			return Err(PushFrameError::ActionNeededProhibited);
		}
		if excluded_connection_ids.is_empty() {
			return Ok(self.state.tx.send(Arc::new(msg)).is_ok());
		}
		let excluded = excluded_connection_ids
			.iter()
			.map(String::as_str)
			.collect::<HashSet<_>>();
		let required_capabilities = required_capabilities_for_message(&msg);
		let recipients = self
			.state
			.connections
			.lock()
			.iter()
			.filter(|(connection_id, connection)| {
				!excluded.contains(connection_id.as_str())
					&& required_capabilities.allows(&connection.capabilities)
			})
			.map(|(connection_id, _)| connection_id)
			.cloned()
			.collect::<Vec<_>>();
		let json = serde_json::to_string(&msg).expect("ServerMessage serialization cannot fail");
		let mut accepted = false;
		for connection_id in recipients {
			accepted |= self.send_to(&connection_id, json.clone()).is_ok();
		}
		Ok(accepted)
	}

	/// Deliver one frame through every currently authenticated connection writer
	/// and wait until each socket write settles. Returns `false` when no client
	/// is connected, a writer rejects delivery, or the bounded wait expires.
	pub async fn push_frame_and_wait(
		&self,
		msg: ServerMessage,
		wait: Duration,
	) -> Result<bool, PushFrameError> {
		if matches!(msg, ServerMessage::ActionNeeded(_)) {
			return Err(PushFrameError::ActionNeededProhibited);
		}
		let senders = self
			.state
			.connections
			.lock()
			.values()
			.filter(|connection| {
				required_capabilities_for_message(&msg).allows(&connection.capabilities)
			})
			.map(|connection| connection.tx.clone())
			.collect::<Vec<_>>();
		if senders.is_empty() {
			return Ok(false);
		}
		let msg = Arc::new(msg);
		let mut receipts = Vec::with_capacity(senders.len());
		for sender in senders {
			let (delivered_tx, delivered_rx) = oneshot::channel();
			if sender
				.send(DirectCommand::Deliver(Arc::clone(&msg), Some(delivered_tx)))
				.is_err()
			{
				return Ok(false);
			}
			receipts.push(delivered_rx);
		}
		let delivered = timeout(wait, async move {
			for receipt in receipts {
				if !matches!(receipt.await, Ok(true)) {
					return false;
				}
			}
			true
		})
		.await
		.unwrap_or(false);
		Ok(delivered)
	}

	/// Publish a session-readiness signal: buffer it (so late-connecting clients
	/// see it on connect) and broadcast it to currently-connected clients.
	///
	/// Unlike [`ServerHandle::push_frame`], this frame is replayed on reconnect,
	/// so a lifecycle control client can wait for readiness deterministically
	/// instead of treating WS-open as readiness.
	pub fn push_session_ready(&self, ready: SessionReady) {
		*self.state.session_ready.lock() = Some(ready.clone());
		let _ = self
			.state
			.tx
			.send(Arc::new(ServerMessage::SessionReady(ready)));
	}

	/// Resolve a pending action locally (e.g. the CLI/TUI answered it).
	///
	/// Broadcasts `action_resolved` so clients mark it non-repliable. A no-op if
	/// the action was already resolved.
	pub fn resolve_local(&self, id: &str, answer: Option<ReplyAnswer>) {
		let resolved = self.state.registry.lock().resolve_local(id, answer);
		if let Some(resolved) = resolved {
			let _ = self
				.state
				.tx
				.send(Arc::new(ServerMessage::ActionResolved(resolved)));
		}
	}

	/// Take the receiver of accepted client replies (forward mode only).
	///
	/// Returns the receiver exactly once; subsequent calls return `None`. The
	/// host drains it, resolves the real gate per reply, then calls
	/// [`ServerHandle::resolve_client`] (or [`ServerHandle::reject`] on
	/// failure).
	#[must_use]
	pub fn take_reply_receiver(
		&self,
	) -> Option<tokio::sync::mpsc::UnboundedReceiver<crate::actions::ClaimedReply>> {
		self.reply_rx.lock().take()
	}

	/// Take authenticated inbound messages paired with their server-assigned
	/// connection identity. Returns the receiver exactly once; subsequent calls
	/// return `None`.
	#[must_use]
	pub fn take_inbound_receiver(&self) -> Option<InboundReceiver> {
		self.inbound_rx.lock().take()
	}

	/// Take raw v3 frames paired with their originating connection id.
	/// Enables private context capabilities for new connections while the
	/// receiver is open.
	#[must_use]
	pub fn take_frame_receiver(&self) -> Option<mpsc::UnboundedReceiver<(String, String)>> {
		let receiver = self.frame_rx.lock().take()?;
		self
			.state
			.frame_receiver_taken
			.store(true, Ordering::Release);
		Some(receiver)
	}

	/// Close an unused raw frame channel without ever advertising a consumer.
	pub fn discard_frame_receiver(&self) {
		drop(self.frame_rx.lock().take());
	}

	/// Take connection-close notifications paired with the disconnected
	/// connection id.
	#[must_use]
	pub fn take_close_receiver(&self) -> Option<mpsc::UnboundedReceiver<String>> {
		self.close_rx.lock().take()
	}

	/// Take negotiated client capability snapshots paired with their connection
	/// id. Returns the receiver exactly once; subsequent calls return `None`.
	#[must_use]
	pub fn take_capability_receiver(&self) -> Option<mpsc::UnboundedReceiver<CapabilityUpdate>> {
		self.capability_rx.lock().take()
	}

	/// Send a validated JSON envelope to one connected v3 SDK client.
	///
	/// The error preserves the destination and frame metadata without retaining
	/// or formatting the payload, so a caller can identify the dropped delivery
	/// without exposing secrets.
	pub fn send_to(&self, connection_id: &str, json: String) -> Result<(), DirectedDeliveryError> {
		self
			.enqueue_directed_frame(connection_id, replace_lone_surrogate_escapes(json))
			.map(|_| ())
	}

	/// Send one directed frame and return an opaque, server-authenticated
	/// receipt for the exact connection generation that accepted it. The
	/// receipt carries no authority outside this server and must be passed to
	/// [`Self::queue_idle_after_directed`].
	pub fn send_to_with_receipt(
		&self,
		connection_id: &str,
		json: String,
	) -> Result<String, DirectedDeliveryError> {
		let frame_bytes = json.len();
		if frame_bytes > RESPONSE_CEILING_BYTES {
			return Err(self.directed_delivery_error(
				DirectedDeliveryErrorKind::OversizedFrame,
				connection_id,
				OVERSIZED_DIRECTED_FRAME_KIND.to_owned(),
				frame_bytes,
				None,
			));
		}
		let json = replace_lone_surrogate_escapes(json);
		let frame_kind = directed_frame_kind(&json);
		let prerequisite_digest = directed_prerequisite_digest(&json).ok_or_else(|| {
			self.directed_delivery_error(
				DirectedDeliveryErrorKind::InvalidFrame,
				connection_id,
				frame_kind.clone(),
				frame_bytes,
				None,
			)
		})?;
		let generation = self.enqueue_directed_frame(connection_id, json)?;
		Ok(sign_directed_delivery_receipt(
			connection_id.to_owned(),
			generation,
			prerequisite_digest,
			self.state.token.as_bytes(),
		))
	}

	fn directed_delivery_error(
		&self,
		kind: DirectedDeliveryErrorKind,
		connection_id: &str,
		frame_kind: String,
		frame_bytes: usize,
		backlog_depth: Option<usize>,
	) -> DirectedDeliveryError {
		DirectedDeliveryError {
			session_id: self.session_id.clone(),
			connection_id: connection_id.to_owned(),
			frame_kind,
			frame_bytes,
			backlog_depth,
			kind,
		}
	}

	fn enqueue_directed_frame(
		&self,
		connection_id: &str,
		json: String,
	) -> Result<String, DirectedDeliveryError> {
		let frame_bytes = json.len();
		if frame_bytes > RESPONSE_CEILING_BYTES {
			return Err(self.directed_delivery_error(
				DirectedDeliveryErrorKind::OversizedFrame,
				connection_id,
				OVERSIZED_DIRECTED_FRAME_KIND.to_owned(),
				frame_bytes,
				None,
			));
		}
		let frame_kind = directed_frame_kind(&json);
		let (json, required_capabilities) = validate_directed_frame(json).ok_or_else(|| {
			self.directed_delivery_error(
				DirectedDeliveryErrorKind::InvalidFrame,
				connection_id,
				frame_kind.clone(),
				frame_bytes,
				None,
			)
		})?;
		let connections = self.state.connections.lock();
		let Some(connection) = connections.get(connection_id) else {
			return Err(self.directed_delivery_error(
				DirectedDeliveryErrorKind::ConnectionUnavailable,
				connection_id,
				frame_kind,
				frame_bytes,
				None,
			));
		};
		if !required_capabilities.allows(&connection.capabilities) {
			return Err(self.directed_delivery_error(
				DirectedDeliveryErrorKind::Unauthorized,
				connection_id,
				frame_kind,
				frame_bytes,
				None,
			));
		}
		let sender = connection.tx.clone();
		let connection_generation = connection.generation.clone();
		let queued_directed_frames = Arc::clone(&connection.queued_directed_frames);
		if !reserve_directed_frame(&queued_directed_frames) {
			return Err(self.directed_delivery_error(
				DirectedDeliveryErrorKind::WriterBacklogFull,
				connection_id,
				frame_kind,
				frame_bytes,
				Some(queued_directed_frames.load(Ordering::Relaxed)),
			));
		}
		let sent = sender
			.send(DirectCommand::DirectedFrame {
				json,
				connection_generation: connection_generation.clone(),
				required_capabilities,
			})
			.is_ok();
		if !sent {
			release_directed_frame(&queued_directed_frames);
			return Err(self.directed_delivery_error(
				DirectedDeliveryErrorKind::ConnectionUnavailable,
				connection_id,
				frame_kind,
				frame_bytes,
				None,
			));
		}
		Ok(connection_generation)
	}

	/// Queue an idle action behind an identity prerequisite for one exact
	/// cohort. Connections named by valid receipts receive only the idle
	/// because their exact generation already accepted the positioned identity.
	/// Other current connections receive the raw identity and idle in one
	/// writer command. A replacement generation never inherits an older
	/// generation's receipt, and connections that join after the registry
	/// snapshot receive neither frame.
	///
	/// Capacity is reserved for the whole cohort before any dependent idle is
	/// enqueued. Saturation therefore rejects the operation without creating an
	/// unbounded waiter or partially publishing the dependency.
	pub fn queue_idle_after_directed(
		&self,
		prerequisite: ServerMessage,
		positioned_receipts: &[String],
		needed: ActionNeeded,
	) -> Result<DependentIdleDeliveryOutcome, PushFrameError> {
		let prerequisite_json =
			serde_json::to_string(&prerequisite).expect("ServerMessage serialization cannot fail");
		self.queue_idle_after_directed_json(prerequisite_json, positioned_receipts, needed)
	}

	/// JSON-preserving variant used by native hosts whose identity payload has
	/// forward-compatible fields not yet modeled by [`ServerMessage`]. The
	/// typed parse below validates the dependency while the original JSON is
	/// retained for both raw delivery and receipt comparison.
	pub fn queue_idle_after_directed_json(
		&self,
		prerequisite_json: String,
		positioned_receipts: &[String],
		needed: ActionNeeded,
	) -> Result<DependentIdleDeliveryOutcome, PushFrameError> {
		let prerequisite_json = replace_lone_surrogate_escapes(prerequisite_json);
		let prerequisite: ServerMessage = serde_json::from_str(&prerequisite_json)
			.map_err(|_| PushFrameError::DependentPrerequisiteInvalid)?;
		let ServerMessage::IdentityHeader(identity) = &prerequisite else {
			return Err(PushFrameError::DependentPrerequisiteInvalid);
		};
		if needed.kind != ActionKind::Idle || !needed.controls.is_empty() {
			return Err(PushFrameError::DependentIdleInvalid);
		}
		if needed.session_id != identity.session_id {
			return Err(PushFrameError::DependentSessionMismatch);
		}

		let Some((prerequisite_json, prerequisite_required_capabilities)) =
			validate_directed_frame(prerequisite_json)
		else {
			return Err(PushFrameError::DependentPrerequisiteInvalid);
		};
		let prerequisite_digest = directed_prerequisite_digest(&prerequisite_json)
			.expect("validated identity prerequisites have a canonical digest");
		let mut positioned = HashMap::<String, String>::new();
		for receipt in positioned_receipts {
			let Some((connection_id, generation, receipt_digest)) =
				verify_directed_delivery_receipt(receipt, self.state.token.as_bytes())
			else {
				return Err(PushFrameError::DeliveryReceiptInvalid);
			};
			if receipt_digest != prerequisite_digest
				|| positioned
					.insert(connection_id, generation.clone())
					.is_some_and(|prior| prior != generation)
			{
				return Err(PushFrameError::DeliveryReceiptInvalid);
			}
		}
		let needed = self.state.registry.lock().note_idle(needed);
		let idle_json = serde_json::to_string(&ServerMessage::ActionNeeded(needed))
			.expect("ServerMessage serialization cannot fail");
		let Some((idle_json, idle_required_capabilities)) = validate_directed_frame(idle_json) else {
			return Err(PushFrameError::DependentIdleInvalid);
		};

		let connections = self.state.connections.lock();
		let mut targets = Vec::with_capacity(connections.len());
		for (connection_id, connection) in connections.iter() {
			let frames = match positioned.get(connection_id) {
				Some(generation) if generation == &connection.generation => {
					vec![(idle_json.clone(), idle_required_capabilities)]
				},
				// A same-id replacement generation is intentionally excluded: an
				// older receipt cannot grant it the dependent raw fallback.
				Some(_) => continue,
				None => vec![
					(prerequisite_json.clone(), prerequisite_required_capabilities),
					(idle_json.clone(), idle_required_capabilities),
				],
			};
			targets.push((
				connection.tx.clone(),
				connection.generation.clone(),
				Arc::clone(&connection.queued_directed_frames),
				frames,
			));
		}
		drop(connections);

		let recipient_count = targets.len();
		if recipient_count == 0 {
			return Ok(DependentIdleDeliveryOutcome {
				status: DependentIdleDeliveryStatus::NoRecipients,
				recipient_count,
				queued_count: 0,
			});
		}

		let mut reserved: Vec<(Arc<AtomicUsize>, usize)> = Vec::with_capacity(targets.len());
		for (_, _, counter, frames) in &targets {
			let count = frames.len();
			if !reserve_directed_frames(counter, count) {
				for (counter, count) in reserved {
					release_directed_frames(&counter, count);
				}
				return Ok(DependentIdleDeliveryOutcome {
					status: DependentIdleDeliveryStatus::Rejected,
					recipient_count,
					queued_count: 0,
				});
			}
			reserved.push((Arc::clone(counter), count));
		}

		let mut queued_count = 0;
		for (sender, connection_generation, counter, frames) in targets {
			let count = frames.len();
			if sender
				.send(DirectCommand::DirectedFrameBatch { frames, connection_generation })
				.is_ok()
			{
				queued_count += 1;
			} else {
				release_directed_frames(&counter, count);
			}
		}

		let status = match queued_count {
			0 => DependentIdleDeliveryStatus::Rejected,
			count if count == recipient_count => DependentIdleDeliveryStatus::Queued,
			_ => DependentIdleDeliveryStatus::Partial,
		};
		Ok(DependentIdleDeliveryOutcome { status, recipient_count, queued_count })
	}

	/// Resolve an unclaimed legacy action. Claimed forward-mode replies require
	/// [`Self::resolve_claim`] with the exact receipt.
	pub fn resolve_client(
		&self,
		id: &str,
		answer: Option<ReplyAnswer>,
		idempotency_key: Option<String>,
	) -> bool {
		let resolved = self
			.state
			.registry
			.lock()
			.resolve_client(id, answer, idempotency_key);
		if let Some(resolved) = resolved {
			let _ = self
				.state
				.tx
				.send(Arc::new(ServerMessage::ActionResolved(resolved)));
			true
		} else {
			false
		}
	}

	/// Resolve a claimed reply by its one-shot receipt and broadcast terminal
	/// state.
	pub fn resolve_claim(
		&self,
		receipt_id: &str,
		answer: Option<ReplyAnswer>,
		idempotency_key: Option<String>,
	) -> bool {
		let resolved = self
			.state
			.registry
			.lock()
			.resolve_claim(receipt_id, answer, idempotency_key);
		if let Some(resolved) = resolved {
			let _ = self
				.state
				.tx
				.send(Arc::new(ServerMessage::ActionResolved(resolved)));
			true
		} else {
			false
		}
	}

	/// Close an invalid claim terminally; callers must reissue under a fresh id.
	pub fn close_claim_invalid(&self, receipt_id: &str) -> bool {
		let resolved = self.state.registry.lock().close_claim_invalid(receipt_id);
		if let Some(resolved) = resolved {
			let _ = self
				.state
				.tx
				.send(Arc::new(ServerMessage::ActionResolved(resolved)));
			true
		} else {
			false
		}
	}

	/// Cancel an outstanding claim during abort or shutdown.
	pub fn cancel_claim(&self, receipt_id: &str) -> bool {
		let resolved = self.state.registry.lock().cancel_claim(receipt_id);
		if let Some(resolved) = resolved {
			let _ = self
				.state
				.tx
				.send(Arc::new(ServerMessage::ActionResolved(resolved)));
			true
		} else {
			false
		}
	}

	/// Reject only an unclaimed legacy reply. Claimed forward-mode replies must
	/// be closed by receipt so they cannot remain orphaned.
	pub fn reject(&self, id: &str, reason: RejectReason) -> bool {
		if self.state.registry.lock().has_claim_for_action(id) {
			return false;
		}
		let _ = self
			.state
			.tx
			.send(Arc::new(ServerMessage::ReplyRejected(ReplyRejected { id: id.to_owned(), reason })));
		true
	}

	/// Update whether the SDK workflow-gate resolver is currently available.
	pub fn set_resolver_available(&self, available: bool) {
		self
			.state
			.resolver_available
			.store(available, Ordering::SeqCst);
	}

	/// Unicast a live acknowledgement to the connection that atomically claimed
	/// the source reply, then await its one terminal correlated outcome.
	pub async fn request_ask_selected_ack(
		&self,
		receipt_id: &str,
		request: AskSelectedAckRequest,
	) -> AskSelectedAckOutcome {
		let action_id = match &request {
			AskSelectedAckRequest::Live { action_id, .. } => action_id,
			AskSelectedAckRequest::Recovery { .. } => {
				return AskSelectedAckOutcome::Failed {
					reason: AskSelectedAckFailedReason::Unsupported,
				};
			},
		};
		if self
			.state
			.registry
			.lock()
			.claim_action_id(receipt_id)
			.as_deref()
			!= Some(action_id)
		{
			return AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::RouteMissing };
		}
		let Some(origin) = self.state.registry.lock().claim_origin(receipt_id) else {
			return AskSelectedAckOutcome::Failed {
				reason: AskSelectedAckFailedReason::SessionClosed,
			};
		};
		match self.state.connections.lock().get(&origin.connection_id) {
			None => {
				return AskSelectedAckOutcome::Failed {
					reason: AskSelectedAckFailedReason::SessionClosed,
				};
			},
			Some(connection) if connection.generation != origin.generation => {
				return AskSelectedAckOutcome::Failed {
					reason: AskSelectedAckFailedReason::SessionClosed,
				};
			},
			Some(connection)
				if !connection
					.capabilities
					.iter()
					.any(|capability| capability == capabilities::ASK_SELECTED_ACK_V1) =>
			{
				return AskSelectedAckOutcome::Failed {
					reason: AskSelectedAckFailedReason::Unsupported,
				};
			},
			Some(_) => {},
		}
		self
			.request_ack(request, Some((origin.connection_id, origin.generation)))
			.await
	}

	/// Select exactly one authenticated acknowledgement-capable participant.
	pub async fn request_recovered_ask_selected_ack(
		&self,
		request: AskSelectedAckRequest,
	) -> AskSelectedAckOutcome {
		match &request {
			AskSelectedAckRequest::Recovery { session_id, .. } if session_id == &self.session_id => {},
			AskSelectedAckRequest::Recovery { .. } => {
				return AskSelectedAckOutcome::Failed {
					reason: AskSelectedAckFailedReason::RouteMissing,
				};
			},
			AskSelectedAckRequest::Live { .. } => {
				return AskSelectedAckOutcome::Failed {
					reason: AskSelectedAckFailedReason::Unsupported,
				};
			},
		}
		let participants: Vec<_> = self
			.state
			.connections
			.lock()
			.iter()
			.filter(|(_, c)| {
				c.capabilities
					.iter()
					.any(|v| v == capabilities::ASK_SELECTED_ACK_V1)
			})
			.map(|(id, c)| (id.clone(), c.generation.clone()))
			.collect();
		match participants.as_slice() {
			[] => AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::NoParticipant },
			[origin] => self.request_ack(request, Some(origin.clone())).await,
			_ => AskSelectedAckOutcome::Failed {
				reason: AskSelectedAckFailedReason::AmbiguousParticipant,
			},
		}
	}

	async fn request_ack(
		&self,
		request: AskSelectedAckRequest,
		origin: Option<(String, String)>,
	) -> AskSelectedAckOutcome {
		let request_id = request.request_id().to_owned();
		let commit_key = request.commit_key().to_owned();
		let deadline_at = request.deadline_at();
		let now_ms = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.unwrap_or_default()
			.as_millis() as i64;
		let remaining_ms = deadline_at.saturating_sub(now_ms);
		if remaining_ms <= 0 {
			return AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::Expired };
		}
		let deadline =
			Duration::from_millis(u64::try_from(remaining_ms).unwrap_or_default().min(10_000));
		let (tx, rx) = oneshot::channel();
		{
			let mut acks = self.state.acks.lock();
			acks.prune();
			if self.state.closing.load(Ordering::Acquire) {
				return AskSelectedAckOutcome::Unknown {
					reason: AskSelectedAckUnknownReason::Shutdown,
				};
			}
			if let Some((outcome, _)) = acks.terminal.get(&commit_key) {
				return outcome.clone();
			}
			if acks.commits.contains_key(&commit_key) || acks.pending.contains_key(&request_id) {
				return AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::Cancelled };
			}
			acks.commits.insert(commit_key.clone(), request_id.clone());
			acks.pending.insert(request_id.clone(), AckPending {
				commit_key,
				origin: origin.clone(),
				dispatched: false,
				waiter: tx,
			});
		}
		let (dispatch_tx, dispatch_rx) = oneshot::channel();
		let direct_tx = origin.as_ref().and_then(|(id, generation)| {
			self
				.state
				.connections
				.lock()
				.get(id)
				.filter(|connection| connection.generation == *generation)
				.map(|connection| connection.tx.clone())
		});
		let queued = direct_tx.is_some_and(|direct_tx| {
			direct_tx
				.send(DirectCommand::Deliver(
					Arc::new(ServerMessage::AskSelectedAckRequest(request)),
					Some(dispatch_tx),
				))
				.is_ok()
		});
		if !queued {
			return self.finish_ack(
				&request_id,
				AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::SessionClosed },
				AskSelectedAckCancelReason::HostTimeout,
			);
		}
		match tokio::time::timeout(deadline, dispatch_rx).await {
			Ok(Ok(true)) => {},
			Ok(Ok(false) | Err(_)) => {
				return self.finish_ack(
					&request_id,
					AskSelectedAckOutcome::Unknown {
						reason: AskSelectedAckUnknownReason::TransportAmbiguous,
					},
					AskSelectedAckCancelReason::HostTimeout,
				);
			},
			Err(_) => {
				return self.finish_ack(
					&request_id,
					AskSelectedAckOutcome::Unknown { reason: AskSelectedAckUnknownReason::HostTimeout },
					AskSelectedAckCancelReason::HostTimeout,
				);
			},
		}
		let now_ms = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.unwrap_or_default()
			.as_millis() as i64;
		let remaining_ms = deadline_at.saturating_sub(now_ms);
		if remaining_ms <= 0 {
			return self.finish_ack(
				&request_id,
				AskSelectedAckOutcome::Unknown { reason: AskSelectedAckUnknownReason::HostTimeout },
				AskSelectedAckCancelReason::HostTimeout,
			);
		}
		match tokio::time::timeout(
			Duration::from_millis(u64::try_from(remaining_ms).unwrap_or_default().min(10_000)),
			rx,
		)
		.await
		{
			Ok(Ok(outcome)) => outcome,
			_ => self.finish_ack(
				&request_id,
				AskSelectedAckOutcome::Unknown { reason: AskSelectedAckUnknownReason::HostTimeout },
				AskSelectedAckCancelReason::HostTimeout,
			),
		}
	}

	fn finish_ack(
		&self,
		request_id: &str,
		outcome: AskSelectedAckOutcome,
		cancel_reason: AskSelectedAckCancelReason,
	) -> AskSelectedAckOutcome {
		let (actual, cancel) = {
			let mut acks = self.state.acks.lock();
			let (actual, finished) = acks.finish(request_id, outcome);
			let cancel = finished.and_then(|(commit_key, origin, dispatched)| {
				dispatched.then_some((commit_key, origin))
			});
			(actual, cancel)
		};
		if let Some((commit_key, Some((id, generation)))) = cancel {
			let direct_tx = self
				.state
				.connections
				.lock()
				.get(&id)
				.filter(|connection| connection.generation == generation)
				.map(|connection| connection.tx.clone());
			if let Some(direct_tx) = direct_tx {
				let _ = direct_tx.send(DirectCommand::Deliver(
					Arc::new(ServerMessage::AskSelectedAckCancel(AskSelectedAckCancel {
						request_id: request_id.to_owned(),
						commit_key,
						reason: cancel_reason,
					})),
					None,
				));
			}
		}
		actual
	}

	/// Terminalize a request and unicast the caller-provided cancellation frame
	/// only when the request was actually dispatched.
	pub fn cancel_ask_selected_ack(&self, cancel: AskSelectedAckCancel) -> AskSelectedAckOutcome {
		let outcome = AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::Cancelled };
		let (actual, dispatched) = {
			let mut acks = self.state.acks.lock();
			let (actual, finished) = acks.cancel(&cancel.request_id, &cancel.commit_key, outcome);
			let dispatched = finished.and_then(|(_, origin, dispatched)| dispatched.then_some(origin));
			(actual, dispatched)
		};
		if let Some(Some((id, generation))) = dispatched {
			let direct_tx = self
				.state
				.connections
				.lock()
				.get(&id)
				.filter(|connection| connection.generation == generation)
				.map(|connection| connection.tx.clone());
			if let Some(direct_tx) = direct_tx {
				let _ = direct_tx.send(DirectCommand::Deliver(
					Arc::new(ServerMessage::AskSelectedAckCancel(cancel)),
					None,
				));
			}
		}
		actual
	}

	/// Number of clients currently subscribed to the broadcast channel.
	#[must_use]
	pub fn client_count(&self) -> usize {
		self.state.tx.receiver_count()
	}

	/// Stop the server. Idempotent: cancels the accept loop and all connection
	/// tasks; safe to call multiple times.
	pub fn stop(&self) {
		self.state.closing.store(true, Ordering::Release);
		let ids: Vec<_> = self.state.acks.lock().pending.keys().cloned().collect();
		for id in ids {
			let _ = self.finish_ack(
				&id,
				AskSelectedAckOutcome::Unknown { reason: AskSelectedAckUnknownReason::Shutdown },
				AskSelectedAckCancelReason::SessionShutdown,
			);
		}
		self.cancel.cancel();
		if let Some(root) = self.state_root.as_deref() {
			let _ = crate::discovery::remove_endpoint(root, &self.session_id);
		}
	}

	/// Stop the server and wait until the accept loop and every connection task
	/// have released their sockets. This is the authoritative filesystem
	/// teardown boundary for callers that remove a server-owned state root.
	pub async fn stop_and_wait(&self) {
		self.stop();
		let _shutdown = self.shutdown_wait.lock().await;
		let task = self.accept_task.lock().take();
		if let Some(task) = task {
			let _ = task.await;
		}
	}
}

impl Drop for ServerHandle {
	fn drop(&mut self) {
		if Arc::strong_count(&self.accept_task) == 1 {
			self.cancel.cancel();
		}
	}
}

/// Bind the loopback endpoint and spawn the accept loop in the background.
///
/// Resolves only after the socket is bound; the returned [`ServerHandle::addr`]
/// reflects the real (possibly ephemeral) port.
///
/// # Errors
/// Returns [`std::io::ErrorKind::InvalidInput`] when the session token is
/// empty, or the bind error if the loopback socket cannot be acquired.
pub async fn start(config: ServerConfig) -> std::io::Result<ServerHandle> {
	if config.token.is_empty() {
		return Err(std::io::Error::new(
			std::io::ErrorKind::InvalidInput,
			"notification server token must not be empty",
		));
	}
	let listener = TcpListener::bind(SocketAddr::new(config.host, config.port)).await?;
	let addr = listener.local_addr()?;
	let (tx, _rx) = broadcast::channel(256);

	if let Some(state_root) = config.state_root.as_deref() {
		let record = EndpointRecord::new(
			config.session_id.as_str(),
			&addr.ip().to_string(),
			addr.port(),
			config.token.as_str(),
		);
		crate::discovery::write_endpoint(state_root, &record)?;
	}

	let (reply_tx, reply_rx) = if config.forward_replies {
		let (tx, rx) = mpsc::unbounded_channel();
		(Some(tx), Some(rx))
	} else {
		(None, None)
	};
	let (inbound_tx, inbound_rx) = mpsc::unbounded_channel::<InboundMessage>();
	let (frame_tx, frame_rx) = mpsc::unbounded_channel();
	let (cap_tx, cap_rx) = mpsc::unbounded_channel();
	let (close_tx, close_rx) = mpsc::unbounded_channel();
	let state = Arc::new(ServerState {
		token: config.token,
		idle_release_v1: config.idle_release_v1,
		registry: Mutex::new(ActionRegistry::new()),
		tx,
		resolver_available: AtomicBool::new(config.resolver_available),
		reply_tx,
		inbound_tx,
		frame_tx,
		frame_receiver_taken: AtomicBool::new(false),
		cap_tx,
		close_tx,
		connections: Mutex::new(HashMap::new()),
		provider_credentials: Mutex::new(config.provider_credentials),
		acks: Mutex::new(AckRegistry::default()),
		closing: AtomicBool::new(false),
		session_ready: Mutex::new(None),
		connection_sequence: AtomicU64::new(1),
	});
	let cancel = CancellationToken::new();
	let accept_task = tokio::spawn(accept_loop(listener, Arc::clone(&state), cancel.clone()));
	Ok(ServerHandle {
		addr,
		state,
		cancel,
		accept_task: Arc::new(Mutex::new(Some(accept_task))),
		shutdown_wait: Arc::new(AsyncMutex::new(())),
		session_id: config.session_id,
		state_root: config.state_root,
		reply_rx: Arc::new(Mutex::new(reply_rx)),
		inbound_rx: Arc::new(Mutex::new(Some(inbound_rx))),
		frame_rx: Arc::new(Mutex::new(Some(frame_rx))),
		capability_rx: Arc::new(Mutex::new(Some(cap_rx))),
		close_rx: Arc::new(Mutex::new(Some(close_rx))),
	})
}

async fn accept_loop(listener: TcpListener, state: Arc<ServerState>, cancel: CancellationToken) {
	let mut connections = JoinSet::new();
	let mut handshakes: JoinSet<Option<ConnectionWebSocket>> = JoinSet::new();
	// Keep one descriptor available so an `EMFILE` accept failure can still
	// drain one queued socket and return the listener to a state where it can
	// make progress once a handshake task releases its descriptor.
	let null_device = if cfg!(windows) { "NUL" } else { "/dev/null" };
	let mut accept_spare = std::fs::File::open(null_device).ok();
	loop {
		tokio::select! {
			() = cancel.cancelled() => break,
			joined = connections.join_next(), if !connections.is_empty() => {
				let _ = joined;
			},
			joined = handshakes.join_next(), if !handshakes.is_empty() => {
				if let Some(Ok(Some(ws))) = joined {
					connections.spawn(handle_conn(ws, Arc::clone(&state), cancel.clone()));
				}
			},
			accepted = listener.accept() => {
				match accepted {
					Ok((stream, _peer)) => {
						if handshakes.len() >= PREAUTH_HANDSHAKE_TASKS {
							match handshakes.try_join_next() {
								Some(Ok(Some(ws))) => {
									connections.spawn(handle_conn(ws, Arc::clone(&state), cancel.clone()));
								},
								Some(Ok(None) | Err(_)) => {},
								None => {
									drop(stream);
									continue;
								},
							}
						}
						handshakes.spawn(handshake_conn(stream, Arc::clone(&state), cancel.clone()));
					},
					Err(error) if is_fd_exhaustion(&error) => {
						if !drain_fd_exhausted_accept(
							&listener,
							&cancel,
							null_device,
							&mut accept_spare,
						)
						.await
						{
							break;
			}
					},
					Err(_) => {
						if !backoff_after_accept_error(&cancel).await {
							break;
			}
					},
				}
			}
		}
	}
	cancel.cancel();
	join_connection_tasks(&mut handshakes, &mut connections).await;
}

async fn drain_fd_exhausted_accept(
	listener: &TcpListener,
	cancel: &CancellationToken,
	null_device: &str,
	accept_spare: &mut Option<std::fs::File>,
) -> bool {
	// With no spare descriptor, accepting another socket would fail repeatedly
	// and leave queued clients ahead of future valid upgrades. Close the reserve,
	// accept one socket for immediate disposal, then recreate the reserve.
	drop(accept_spare.take());
	let drained = tokio::select! {
		() = cancel.cancelled() => return false,
		accepted = listener.accept() => accepted,
	};
	match drained {
		Ok((stream, _peer)) => drop(stream),
		Err(_) => {
			if !backoff_after_accept_error(cancel).await {
				return false;
			}
		},
	}
	*accept_spare = std::fs::File::open(null_device).ok();
	true
}

async fn backoff_after_accept_error(cancel: &CancellationToken) -> bool {
	tokio::select! {
		() = cancel.cancelled() => false,
		() = sleep(ACCEPT_ERROR_BACKOFF) => true,
	}
}

#[cfg(unix)]
fn is_fd_exhaustion(error: &std::io::Error) -> bool {
	matches!(error.raw_os_error(), Some(code) if code == libc::EMFILE || code == libc::ENFILE)
}

#[cfg(windows)]
fn is_fd_exhaustion(error: &std::io::Error) -> bool {
	// WSAEMFILE (the Winsock form of ERROR_TOO_MANY_OPEN_FILES).
	matches!(error.raw_os_error(), Some(4 | 10024))
}

#[cfg(not(any(unix, windows)))]
fn is_fd_exhaustion(_error: &std::io::Error) -> bool {
	false
}

type ConnectionWebSocket = tokio_tungstenite::WebSocketStream<TcpStream>;

async fn join_connection_tasks<A: 'static, B: 'static>(
	handshakes: &mut JoinSet<A>,
	connections: &mut JoinSet<B>,
) {
	let joined = timeout(CONNECTION_JOIN_GRACE, async {
		while !handshakes.is_empty() || !connections.is_empty() {
			tokio::select! {
				_ = handshakes.join_next(), if !handshakes.is_empty() => {},
				_ = connections.join_next(), if !connections.is_empty() => {},
			}
		}
	})
	.await;
	if joined.is_err() {
		handshakes.abort_all();
		connections.abort_all();
		while handshakes.join_next().await.is_some() {}
		while connections.join_next().await.is_some() {}
	}
}

#[allow(
	clippy::result_large_err,
	reason = "ErrorResponse is the type mandated by tokio-tungstenite's accept_hdr_async callback"
)]
async fn handshake_conn(
	stream: TcpStream,
	state: Arc<ServerState>,
	cancel: CancellationToken,
) -> Option<ConnectionWebSocket> {
	let expected = state.token.clone();
	let authenticated = Arc::new(AtomicBool::new(false));
	let authenticated_for_auth = Arc::clone(&authenticated);
	let auth = move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
		if token_from_query(req.uri().query()).is_some_and(|t| tokens_match(&t, &expected)) {
			authenticated_for_auth.store(true, Ordering::Release);
			Ok(resp)
		} else {
			let body = ErrorResponse::new(Some("unauthorized".to_owned()));
			let (mut parts, body) = body.into_parts();
			parts.status = StatusCode::UNAUTHORIZED;
			Err(ErrorResponse::from_parts(parts, body))
		}
	};
	// Tungstenite applies the frame ceiling from the frame header, before it
	// accumulates the payload into a message or this server parses/clones it.
	let ws_config = WebSocketConfig {
		max_message_size: Some(REQUEST_FRAME_BYTES),
		max_frame_size: Some(REQUEST_FRAME_BYTES),
		..WebSocketConfig::default()
	};
	let accepted = tokio::select! {
		() = cancel.cancelled() => return None,
		accepted = timeout(
			HANDSHAKE_DEADLINE,
			tokio_tungstenite::accept_hdr_async_with_config(stream, auth, Some(ws_config)),
		) => accepted,
	};
	match accepted {
		Ok(Ok(ws)) if authenticated.load(Ordering::Acquire) => Some(ws),
		Ok(Ok(_) | Err(_)) | Err(_) => None,
	}
}

async fn handle_conn(ws: ConnectionWebSocket, state: Arc<ServerState>, cancel: CancellationToken) {
	let connection_id =
		format!("connection:{}", state.connection_sequence.fetch_add(1, Ordering::Relaxed));
	let generation = "0".to_owned();
	let (direct_tx, mut direct_rx) = mpsc::unbounded_channel::<DirectCommand>();
	let queued_directed_frames = Arc::new(AtomicUsize::new(0));
	let mut rx = state.tx.subscribe();
	let (mut write, mut read) = ws.split();
	let mut hello = ServerHello {
		protocol_version: PROTOCOL_VERSION,
		capabilities:     vec![
			capabilities::THREADED.into(),
			capabilities::CONTEXT.into(),
			capabilities::TURN_STREAM.into(),
			capabilities::TURN_STREAM_COMPACT_V1.into(),
			capabilities::SESSION_HOST_OBSERVER_V1.into(),
			capabilities::IMAGES.into(),
			capabilities::CONFIG.into(),
			capabilities::CLIENT_PING_PONG.into(),
			capabilities::SESSION_READY.into(),
			capabilities::ASK_CONTROLS_V1.into(),
			capabilities::ASK_SELECTED_ACK_V1.into(),
			capabilities::TOOL_ACTIVITY_V1.into(),
			capabilities::AWAITING_INPUT_V1.into(),
			capabilities::EPHEMERAL_TURN_V1.into(),
		],
		connection_id:    Some(connection_id.clone()),
	};
	if state.frame_receiver_taken.load(Ordering::Acquire) && !state.frame_tx.is_closed() {
		if state.idle_release_v1 {
			hello
				.capabilities
				.push(capabilities::SESSION_RELEASE_IDLE_V1.into());
		}
		hello.capabilities.extend([
			capabilities::PARENT_CAPABILITY_VERIFY_V1.to_owned(),
			capabilities::INHERITED_CONTEXT_INSTALL_V2.to_owned(),
			capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1.to_owned(),
			capabilities::TURN_PROMPT_CORRELATION_V1.to_owned(),
		]);
	}
	if send_msg(&mut write, &ServerMessage::Hello(hello))
		.await
		.is_err()
	{
		return;
	}

	state
		.connections
		.lock()
		.insert(connection_id.clone(), Connection {
			generation:             generation.clone(),
			capabilities:           Vec::new(),
			negotiation:            Negotiation::AwaitingHello,
			delivered:              None,
			provider_credential:    None,
			queued_directed_frames: Arc::clone(&queued_directed_frames),
			tx:                     direct_tx.clone(),
		});
	let _cleanup =
		ConnectionCleanup::new(Arc::clone(&state), connection_id.clone(), generation.clone());

	// Replay readiness before ask presentation; the ask itself is tailored by the
	// connection task after insertion and never written before ClientHello policy.
	let ready_replay = state.session_ready.lock().clone();
	if let Some(ready) = ready_replay
		&& send_msg(&mut write, &ServerMessage::SessionReady(ready))
			.await
			.is_err()
	{
		return;
	}
	let _ = direct_tx.send(DirectCommand::ReevaluateAsk);

	let grace = sleep(CLIENT_HELLO_GRACE);
	tokio::pin!(grace);
	let mut awaiting = true;

	loop {
		tokio::select! {
			() = cancel.cancelled() => {
				while let Ok(direct) = direct_rx.try_recv() {
					let sent = match direct {
						DirectCommand::Deliver(message, dispatched) => {
							if !may_deliver_message(&state, &connection_id, &message)
								|| !prepare_direct_ack(&state, &message)
							{
								if let Some(dispatched) = dispatched {
									let _ = dispatched.send(false);
								}
								continue;
							}
							let sent = send_msg(&mut write, &message).await.is_ok();
							if let Some(dispatched) = dispatched {
								let _ = dispatched.send(sent);
							}
							sent
						},
						DirectCommand::DirectedFrame {
							json,
							connection_generation,
							required_capabilities,
						} => {
							release_directed_frame(&queued_directed_frames);
							may_deliver_directed_frame(
								&state,
								&connection_id,
								&connection_generation,
								required_capabilities,
							) && write.send(Message::Text(json)).await.is_ok()
						},
						DirectCommand::DirectedFrameBatch {
							frames,
							connection_generation,
						} => {
							let mut sent = true;
							for (json, required_capabilities) in frames {
								release_directed_frame(&queued_directed_frames);
								if sent
									&& may_deliver_directed_frame(
										&state,
										&connection_id,
										&connection_generation,
										required_capabilities,
									)
								{
									sent = write.send(Message::Text(json)).await.is_ok();
								}
							}
							sent
						},
						DirectCommand::ReevaluateAsk => true,
					};
					if !sent {
						break;
					}
				}
				break;
			},
			() = &mut grace, if awaiting => {
				awaiting = false;
				if let Some(connection) = state.connections.lock().get_mut(&connection_id) {
					connection.negotiation = Negotiation::TimedOut;
				}
				let _ = direct_tx.send(DirectCommand::ReevaluateAsk);
			},
			incoming = read.next() => {
				match incoming {
					Some(Ok(Message::Text(text))) => {
						if text.len() > REQUEST_FRAME_BYTES
							|| !handle_text(
								text.as_str(),
								&state,
								&mut write,
								&connection_id,
								&generation,
								&mut awaiting,
								&direct_tx,
							).await
						{
							let _ = reject_frame(&mut write, CloseCode::Size, "request frame exceeds 256 KiB").await;
							break;
						}
					},
					Some(Ok(Message::Binary(_))) => {
						let _ = reject_frame(&mut write, CloseCode::Unsupported, "binary protocol frames are unsupported").await;
						break;
					},
					Some(Ok(Message::Ping(payload))) => {
						if write.send(Message::Pong(payload)).await.is_err() {
							break;
						}
					},
					Some(Ok(Message::Close(_))) | None => break,
					Some(Err(Error::Capacity(_))) => {
						let _ = reject_frame(&mut write, CloseCode::Size, "request frame exceeds 256 KiB").await;
						break;
					},
					Some(Ok(_)) => {},
					Some(Err(_)) => break,
				}
			},
			direct = direct_rx.recv() => {
				let Some(direct) = direct else {
					break;
				};
				match direct {
					DirectCommand::Deliver(message, dispatched) => {
						if !may_deliver_message(&state, &connection_id, &message)
							|| !prepare_direct_ack(&state, &message)
						{
							if let Some(dispatched) = dispatched {
								let _ = dispatched.send(false);
							}
							continue;
						}
						let sent = send_msg(&mut write, &message).await.is_ok();
						if let Some(dispatched) = dispatched {
							let _ = dispatched.send(sent);
						}
						if !sent {
							break;
						}
					},
					DirectCommand::DirectedFrame {
						json,
						connection_generation,
						required_capabilities,
					} => {
						release_directed_frame(&queued_directed_frames);
						if may_deliver_directed_frame(
							&state,
							&connection_id,
							&connection_generation,
							required_capabilities,
						) && write.send(Message::Text(json)).await.is_err() {
							break;
						}
					},
					DirectCommand::DirectedFrameBatch {
						frames,
						connection_generation,
					} => {
						let mut failed = false;
						for (json, required_capabilities) in frames {
							release_directed_frame(&queued_directed_frames);
							if !failed
								&& may_deliver_directed_frame(
									&state,
									&connection_id,
									&connection_generation,
									required_capabilities,
								)
								&& write.send(Message::Text(json)).await.is_err()
							{
								failed = true;
							}
						}
						if failed {
							break;
						}
					},
					DirectCommand::ReevaluateAsk => {
						if !reevaluate_ask(&state, &mut write, &connection_id).await {
							break;
						}
					},
				}
			},
			broadcasted = rx.recv() => {
				match broadcasted {
					Ok(msg) => {
						let allowed = !matches!(
							msg.as_ref(),
							ServerMessage::ActionNeeded(needed)
								if needed.kind != ActionKind::Idle || !needed.controls.is_empty()
						)
							&& may_deliver_message(&state, &connection_id, &msg);
						if allowed && send_msg(&mut write, &msg).await.is_err() {
							break;
						}
					},
					Err(broadcast::error::RecvError::Lagged(_)) => {},
					Err(broadcast::error::RecvError::Closed) => break,
				}
			},
		}
	}
}

/// Reevaluate the canonical ask inside the connection task so its write is
/// serialized with all broadcast and direct frames. The registry retains only
/// canonical action data; this constant-space record is presentation authority.
async fn reevaluate_ask<S>(state: &Arc<ServerState>, write: &mut S, connection_id: &str) -> bool
where
	S: SinkExt<Message> + Unpin,
{
	let Some((needed, workflow_gate_id, identity)) = state.registry.lock().current_wire_snapshot()
	else {
		return true;
	};

	let Some((negotiation, client_capabilities, delivered)) = state
		.connections
		.lock()
		.get(connection_id)
		.map(|connection| {
			(connection.negotiation, connection.capabilities.clone(), connection.delivered.clone())
		})
	else {
		return false;
	};

	let presentation = if needed.controls.is_empty() {
		Some(Presentation::Full)
	} else {
		match negotiation {
			Negotiation::AwaitingHello => None,
			Negotiation::TimedOut => Some(Presentation::Unavailable),
			Negotiation::Negotiated
				if client_capabilities
					.iter()
					.any(|capability| capability == capabilities::ASK_CONTROLS_V1) =>
			{
				Some(Presentation::Full)
			},
			Negotiation::Negotiated => Some(Presentation::Unavailable),
		}
	};
	let Some(presentation) = presentation else {
		return true;
	};
	if delivered.as_ref().is_some_and(|delivered| {
		delivered.identity == identity
			&& (delivered.presentation == presentation || delivered.presentation == Presentation::Full)
	}) {
		return true;
	}

	// Confirm current identity immediately before the connection writer emits.
	if state.registry.lock().current_identity().as_ref() != Some(&identity) {
		return true;
	}
	let sent = match presentation {
		Presentation::Full => match workflow_gate_id {
			Some(workflow_gate_id) => {
				let Ok(json) = serialize_workflow_gate_action_needed(&needed, &workflow_gate_id) else {
					return false;
				};
				write.send(Message::Text(json)).await.map_err(|_| ())
			},
			None => send_msg(write, &ServerMessage::ActionNeeded(needed)).await,
		},
		Presentation::Unavailable => {
			send_msg(
				write,
				&ServerMessage::ActionUnavailable(ActionUnavailable {
					id:                    needed.id,
					session_id:            needed.session_id,
					reason:                ActionUnavailableReason::MissingCapability,
					required_capabilities: vec![capabilities::ASK_CONTROLS_V1.into()],
				}),
			)
			.await
		},
	};
	if sent.is_err() {
		return false;
	}
	if let Some(connection) = state.connections.lock().get_mut(connection_id) {
		connection.delivered = Some(Delivered { identity, presentation });
	}
	true
}

/// Returns `false` when the connection should close.
async fn handle_text<S>(
	text: &str,
	state: &Arc<ServerState>,
	write: &mut S,
	connection_id: &str,
	generation: &str,
	awaiting: &mut bool,
	direct_tx: &mpsc::UnboundedSender<DirectCommand>,
) -> bool
where
	S: SinkExt<Message> + Unpin,
{
	if is_v3_frame(text) {
		// event_replay can negotiate capabilities on the same authenticated socket
		// as hello. Publish the merged native snapshot before forwarding the request.
		let Ok(frame) = serde_json::from_str::<serde_json::Value>(text) else {
			return true;
		};
		let kind = frame.get("type").and_then(serde_json::Value::as_str);
		if kind == Some("provider_human_reply_attestation") {
			let claimed_connection = frame
				.get("connectionId")
				.and_then(serde_json::Value::as_str);
			let proof = frame.get("proof").and_then(serde_json::Value::as_str);
			if claimed_connection == Some(connection_id) {
				if let Some(proof) = proof
					&& let Some(verified) = state.verify_provider_proof(connection_id, proof)
				{
					state.install_provider_attestation(connection_id, &verified);
				}
				// Publish a proof-free role marker on the ordered frame channel so the
				// host classifies legacy provider-attested adapters before any later
				// v3 request or delivery on this connection.
				let _ = state.frame_tx.send((
					connection_id.to_owned(),
					format!(
						"{{\"type\":\"provider_human_reply_attestation\",\"connectionId\":\"\
						 {connection_id}\"}}"
					),
				));
			}
			return true;
		}
		if matches!(kind, Some("inherited_context_install" | "parent_capability_verify")) {
			// Unsupported requests (including a receiver lost after Hello) are ignored.
			if state.frame_receiver_taken.load(Ordering::Acquire) {
				let _ = state
					.frame_tx
					.send((connection_id.to_owned(), text.to_owned()));
			}
			return true;
		}
		if kind == Some("event_replay")
			&& let Some(requested) = frame
				.get("capabilities")
				.and_then(serde_json::Value::as_array)
			&& requested.iter().all(serde_json::Value::is_string)
		{
			let _ = state
				.connections
				.lock()
				.get_mut(connection_id)
				.map(|connection| {
					for capability in requested.iter().filter_map(serde_json::Value::as_str) {
						if !connection
							.capabilities
							.iter()
							.any(|existing| existing == capability)
						{
							connection.capabilities.push(capability.to_owned());
						}
					}
					connection.negotiation = Negotiation::Negotiated;
					*awaiting = false;
					let _ = state.cap_tx.send(CapabilityUpdate {
						connection_id: connection_id.to_owned(),
						capabilities:  connection.capabilities.clone(),
					});
				});
			let _ = direct_tx.send(DirectCommand::ReevaluateAsk);
		}
		return state
			.frame_tx
			.send((
				connection_id.to_owned(),
				attach_event_replay_capabilities(text, state, connection_id),
			))
			.is_ok();
	}
	let Ok(msg) = serde_json::from_str::<ClientMessage>(text) else {
		// Ignore malformed frames without tearing down the connection.
		return true;
	};
	let reply = match msg {
		ClientMessage::Reply(reply) => reply,
		// Inbound free-text injection / ephemeral side question / in-thread config
		// command: forward to the host (token-authorized) and stop. These are not
		// action replies.
		ClientMessage::UserMessage(u) => {
			if tokens_match(&u.token, &state.token) {
				let _ = state.inbound_tx.send(InboundMessage {
					connection_id: connection_id.to_owned(),
					message:       ClientMessage::UserMessage(u),
				});
			}
			return true;
		},
		ClientMessage::EphemeralTurn(turn) => {
			if tokens_match(&turn.token, &state.token) {
				let _ = state.inbound_tx.send(InboundMessage {
					connection_id: connection_id.to_owned(),
					message:       ClientMessage::EphemeralTurn(turn),
				});
			}
			return true;
		},
		ClientMessage::EphemeralTurnCancel(cancel) => {
			if tokens_match(&cancel.token, &state.token) {
				let _ = state.inbound_tx.send(InboundMessage {
					connection_id: connection_id.to_owned(),
					message:       ClientMessage::EphemeralTurnCancel(cancel),
				});
			}
			return true;
		},
		ClientMessage::ConfigCommand(c) => {
			if tokens_match(&c.token, &state.token) {
				let _ = state.inbound_tx.send(InboundMessage {
					connection_id: connection_id.to_owned(),
					message:       ClientMessage::ConfigCommand(c),
				});
			}
			return true;
		},
		ClientMessage::ControlCommand(c) => {
			if tokens_match(&c.token, &state.token) {
				let _ = state.inbound_tx.send(InboundMessage {
					connection_id: connection_id.to_owned(),
					message:       ClientMessage::ControlCommand(c),
				});
			}
			return true;
		},
		ClientMessage::Ping(p) => {
			return send_msg(write, &ServerMessage::Pong(Pong { nonce: p.nonce }))
				.await
				.is_ok();
		},
		ClientMessage::AskSelectedAckResult(result) => {
			state
				.acks
				.lock()
				.settle_result(connection_id, generation, &result);
			return true;
		},
		ClientMessage::Hello(hello) => {
			*awaiting = false;
			let capabilities =
				if let Some(connection) = state.connections.lock().get_mut(connection_id) {
					for capability in hello.capabilities {
						if !connection.capabilities.contains(&capability) {
							connection.capabilities.push(capability);
						}
					}
					connection.negotiation = Negotiation::Negotiated;
					Some(connection.capabilities.clone())
				} else {
					None
				};
			if let Some(capabilities) = capabilities {
				let _ = state
					.cap_tx
					.send(CapabilityUpdate { connection_id: connection_id.to_owned(), capabilities });
			}
			let _ = direct_tx.send(DirectCommand::ReevaluateAsk);
			return true;
		},
		ClientMessage::Unknown => return true,
	};

	let authorized = tokens_match(&reply.token, &state.token);
	let resolver = state.resolver_available.load(Ordering::SeqCst);

	// Forward mode: accepted replies go to the host, which must settle the exact
	// claim receipt after resolving the real gate.
	if let Some(reply_tx) = &state.reply_tx {
		// Hold credential and connection locks across registry claim creation so
		// credential replacement is linearized with reply authorization and the
		// claim revalidates current provenance instead of a cached boolean.
		let classification = {
			let provider_credentials = state.provider_credentials.lock();
			let connections = state.connections.lock();
			let connection = connections
				.get(connection_id)
				.filter(|connection| connection.generation == generation);
			let delivered = connection.and_then(|connection| match &connection.delivered {
				Some(Delivered { identity, presentation: Presentation::Full }) => {
					Some(identity.clone())
				},
				_ => None,
			});
			let provider_human_reply = connection.is_some_and(|connection| {
				connection
					.provider_credential
					.as_deref()
					.is_some_and(|credential| provider_credentials.contains(credential))
			});
			state
				.registry
				.lock()
				.claim_reply_if_delivered_with_provider(
					delivered.as_ref(),
					&reply,
					connection_id,
					generation,
					authorized,
					resolver,
					provider_human_reply,
				)
		};
		return match classification {
			ClaimOutcome::Forward(claim) => {
				let receipt_id = claim.reply_receipt_id.clone();
				if reply_tx.send(claim).is_err() {
					let resolved = state.registry.lock().cancel_claim(&receipt_id);
					if let Some(resolved) = resolved {
						let _ = state
							.tx
							.send(Arc::new(ServerMessage::ActionResolved(resolved)));
					}
				}
				true
			},
			ClaimOutcome::Duplicate => true,
			ClaimOutcome::Reject(reason) => {
				send_msg(write, &ServerMessage::ReplyRejected(ReplyRejected { id: reply.id, reason }))
					.await
					.is_ok()
			},
		};
	}

	let delivered = state
		.connections
		.lock()
		.get(connection_id)
		.filter(|connection| connection.generation == generation)
		.and_then(|connection| match &connection.delivered {
			Some(Delivered { identity, presentation: Presentation::Full }) => Some(identity.clone()),
			_ => None,
		});
	let outcome = state.registry.lock().apply_reply_if_delivered(
		delivered.as_ref(),
		&reply,
		authorized,
		resolver,
	);

	match outcome {
		ReplyOutcome::Resolved(resolved) => {
			// Broadcast so every client (including this one) marks it non-repliable.
			let _ = state
				.tx
				.send(Arc::new(ServerMessage::ActionResolved(resolved)));
			true
		},
		ReplyOutcome::DuplicateAccepted => true,
		ReplyOutcome::Rejected(reason) => {
			// Reply rejections go only to the offending client.
			send_msg(write, &ServerMessage::ReplyRejected(ReplyRejected { id: reply.id, reason }))
				.await
				.is_ok()
		},
	}
}

async fn reject_frame<S>(write: &mut S, code: CloseCode, reason: &'static str) -> Result<(), ()>
where
	S: SinkExt<Message> + Unpin,
{
	write
		.send(Message::Close(Some(CloseFrame { code, reason: reason.into() })))
		.await
		.map_err(|_| ())
}

async fn send_msg<S>(write: &mut S, msg: &ServerMessage) -> Result<(), ()>
where
	S: SinkExt<Message> + Unpin,
{
	let json = serde_json::to_string(msg).map_err(|_| ())?;
	write.send(Message::Text(json)).await.map_err(|_| ())
}

/// Attaches the authoritative, locally negotiated capability set to forwarded
/// `event_replay` frames. Negotiation is handled before forwarding the request,
/// so this does not depend on an asynchronously mirrored host cache.
fn attach_event_replay_capabilities(
	text: &str,
	state: &ServerState,
	connection_id: &str,
) -> String {
	let Ok(mut frame) = serde_json::from_str::<serde_json::Value>(text) else {
		return text.to_owned();
	};
	if frame.get("type").and_then(serde_json::Value::as_str) != Some("event_replay") {
		return text.to_owned();
	}
	let capabilities = state
		.connections
		.lock()
		.get(connection_id)
		.map_or_else(Vec::new, |connection| connection.capabilities.clone());
	if let Some(object) = frame.as_object_mut() {
		object.insert(
			"capabilities".to_owned(),
			serde_json::Value::Array(
				capabilities
					.into_iter()
					.map(serde_json::Value::String)
					.collect(),
			),
		);
		return serde_json::to_string(&frame).unwrap_or_else(|_| text.to_owned());
	}
	text.to_owned()
}

fn only_keys(value: &serde_json::Value, keys: &[&str]) -> bool {
	value
		.as_object()
		.is_some_and(|object| object.keys().all(|key| keys.contains(&key.as_str())))
}

fn hex_locator(value: &serde_json::Value) -> bool {
	value.as_str().is_some_and(|value| {
		value.len() == 64
			&& value
				.bytes()
				.all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
	})
}

fn valid_tool_name(tool: &str) -> bool {
	(1..=256).contains(&tool.len())
		&& tool
			.bytes()
			.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn valid_base64url_run(value: &serde_json::Value, min: usize, max: usize) -> bool {
	value.as_str().is_some_and(|value| {
		(min..=max).contains(&value.len())
			&& value
				.bytes()
				.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
	})
}

fn valid_sealed_runtime_auth(value: &serde_json::Value) -> bool {
	only_keys(value, &["algorithm", "iv", "tag", "ciphertext"])
		&& value.get("algorithm").and_then(serde_json::Value::as_str) == Some("aes-256-gcm")
		&& value
			.get("iv")
			.is_some_and(|iv| valid_base64url_run(iv, 16, 64))
		&& value
			.get("tag")
			.is_some_and(|tag| valid_base64url_run(tag, 16, 64))
		&& value
			.get("ciphertext")
			.is_some_and(|ciphertext| valid_base64url_run(ciphertext, 1, 65_536))
}

fn valid_inherited_context(value: &serde_json::Value) -> bool {
	let Some(object) = value.as_object() else {
		return false;
	};
	let auth = value.get("auth").and_then(serde_json::Value::as_str);
	let shape_valid = match object.get("version").and_then(serde_json::Value::as_u64) {
		Some(1) => only_keys(value, &[
			"version",
			"agentDir",
			"auth",
			"authStore",
			"credentialRowId",
			"enableMcpAutoload",
			"requireProjectMcpOptIn",
			"disableProjectPlugins",
			"modelId",
			"tools",
			"mcpTools",
			"readOnly",
			"plan",
			"runtimeAuth",
			"clientOnlyCapabilities",
			"rootSessionId",
			"depth",
		]),
		Some(2) => {
			only_keys(value, &[
				"version",
				"agentDir",
				"auth",
				"authStore",
				"credentialRowId",
				"enableMcpAutoload",
				"requireProjectMcpOptIn",
				"disableProjectPlugins",
				"modelId",
				"tools",
				"mcpTools",
				"readOnly",
				"plan",
				"runtimeAuth",
				"clientOnlyCapabilities",
				"rootSessionId",
				"depth",
				"processExecution",
			]) && object
				.get("processExecution")
				.is_some_and(serde_json::Value::is_boolean)
		},
		_ => false,
	};
	shape_valid
		&& matches!(auth, Some("persisted" | "runtime"))
		&& match auth {
			Some("persisted") => !object.contains_key("runtimeAuth"),
			Some("runtime") => value
				.get("runtimeAuth")
				.is_some_and(valid_sealed_runtime_auth),
			_ => false,
		} && value
		.get("requireProjectMcpOptIn")
		.is_none_or(|value| value.as_bool() == Some(true))
		&& value
			.get("disableProjectPlugins")
			.is_none_or(|value| value.as_bool() == Some(true))
		&& value.get("authStore").is_some_and(hex_locator)
		&& match auth {
			Some("persisted") => value
				.get("credentialRowId")
				.and_then(serde_json::Value::as_u64)
				.is_some_and(|row| (1..=9_007_199_254_740_991).contains(&row)),
			Some("runtime") => value.get("credentialRowId").is_none_or(|row| {
				row.as_u64()
					.is_some_and(|row| (1..=9_007_199_254_740_991).contains(&row))
			}),
			_ => false,
		} && value
		.get("enableMcpAutoload")
		.is_some_and(serde_json::Value::is_boolean)
		&& value
			.get("agentDir")
			.and_then(serde_json::Value::as_str)
			.is_some_and(|s| !s.is_empty())
		&& value
			.get("modelId")
			.and_then(serde_json::Value::as_str)
			.is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 512)
		&& value.get("rootSessionId").is_none_or(|id| {
			id.as_str().is_some_and(|id| {
				let len = id.encode_utf16().count();
				(1..=256).contains(&len)
			})
		}) && value
		.get("depth")
		.is_none_or(|depth| depth.as_u64().is_some_and(|depth| depth <= 64))
		&& value
			.get("clientOnlyCapabilities")
			.is_none_or(|capabilities| {
				capabilities.as_array().is_some_and(|capabilities| {
					capabilities.len() <= 32
						&& capabilities.iter().all(|capability| {
							capability
								.as_str()
								.is_some_and(|capability| capability.encode_utf16().count() <= 128)
						})
				})
			}) && value
		.get("readOnly")
		.is_some_and(serde_json::Value::is_boolean)
		&& value.get("plan").is_some_and(serde_json::Value::is_boolean)
		&& value
			.get("tools")
			.and_then(serde_json::Value::as_array)
			.is_some_and(|tools| {
				tools.len() <= 1024
					&& tools
						.iter()
						.all(|tool| tool.as_str().is_some_and(valid_tool_name))
			}) && value
		.get("mcpTools")
		.and_then(serde_json::Value::as_object)
		.is_some_and(|mcp_tools| {
			mcp_tools.len() <= 1024
				&& mcp_tools
					.iter()
					.all(|(name, identity)| valid_tool_name(name) && hex_locator(identity))
		})
}
fn valid_context_install(value: &serde_json::Value) -> bool {
	let Some(binding) = value.get("binding") else {
		return false;
	};
	only_keys(value, &["type", "id", "binding", "context", "signature"])
		&& value
			.get("id")
			.and_then(serde_json::Value::as_str)
			.is_some_and(|s| !s.is_empty())
		&& only_keys(binding, &["childId", "leaseId", "grantEpoch"])
		&& ["childId", "leaseId", "grantEpoch"].iter().all(|key| {
			binding
				.get(key)
				.and_then(serde_json::Value::as_str)
				.is_some_and(|s| {
					(16..=128).contains(&s.len())
						&& s
							.bytes()
							.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
				})
		}) && value.get("context").is_some_and(valid_inherited_context)
		&& value.get("signature").is_some_and(hex_locator)
}

// Only event discriminators are protocol fields. Nested tool arguments are
// application data.
fn is_private_event(event: &serde_json::Value) -> bool {
	[event.get("kind"), event.get("name"), event.get("payload").and_then(|p| p.get("type"))]
		.into_iter()
		.flatten()
		.any(|kind| {
			matches!(
				kind.as_str(),
				Some(
					"inherited_context_install"
						| "inherited_context_install_result"
						| "parent_capability_verify"
						| "parent_capability_verify_result"
				)
			)
		})
}

fn is_v3_frame(text: &str) -> bool {
	let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
		return false;
	};
	match value.get("type").and_then(serde_json::Value::as_str) {
		Some("inherited_context_install") => return valid_context_install(&value),
		Some("provider_human_reply_attestation") => {
			return only_keys(&value, &["type", "connectionId", "proof"])
				&& value
					.get("connectionId")
					.is_some_and(serde_json::Value::is_string)
				&& value.get("proof").is_some_and(serde_json::Value::is_string);
		},
		Some("parent_capability_verify") => {
			return only_keys(&value, &[
				"type",
				"id",
				"nonce",
				"ownerSessionId",
				"epoch",
				"capability",
				"cwd",
				"contextRequired",
			]) && value
				.get("contextRequired")
				.is_none_or(serde_json::Value::is_boolean);
		},
		_ => {},
	}
	matches!(
		value.get("type").and_then(serde_json::Value::as_str),
		Some(
			"control_request"
				| "query_request"
				| "event_replay"
				| "register_provider"
				| "provider_heartbeat"
				| "lease_release"
				| "reverse_response"
				| "reverse_update"
				| "session_activate"
				| "master_capability_verify"
		)
	)
}

/// Extract the `token` query parameter value (no percent-decoding; tokens are
/// generated URL-safe).
pub(crate) fn token_from_query(query: Option<&str>) -> Option<String> {
	let query = query?;
	query.split('&').find_map(|pair| {
		let mut it = pair.splitn(2, '=');
		(it.next() == Some("token")).then(|| it.next().unwrap_or("").to_owned())
	})
}

/// Constant-time-ish token comparison (length is allowed to leak).
pub(crate) fn tokens_match(a: &str, b: &str) -> bool {
	let (a, b) = (a.as_bytes(), b.as_bytes());
	if a.len() != b.len() {
		return false;
	}
	let mut diff = 0u8;
	for (x, y) in a.iter().zip(b) {
		diff |= x ^ y;
	}
	diff == 0
}

#[cfg(test)]
mod tests {
	use std::net::Ipv6Addr;

	use futures_util::SinkExt;
	use tokio::io::{AsyncReadExt, AsyncWriteExt};
	use tokio_tungstenite::connect_async;

	use super::*;
	use crate::protocol::{
		ActionKind, AskControl, ClientHello, Ping, Reply, ToolActivity, ToolActivityPhase,
	};

	// Tokio's mock clock is process-global. Acquire the lock before constructing
	// a paused runtime so concurrent libtest workers cannot share its clock.
	static PAUSED_TIME_TEST_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

	#[tokio::test]
	async fn replacing_provider_credentials_clears_removed_attestations() {
		let mut config = ServerConfig::new("s", "secret");
		config.set_provider_human_reply_credentials(vec!["removed".into(), "shared".into()]);
		let handle = start(config).await.unwrap();
		let mut channels = ["removed", "shared"].map(|id| {
			let (tx, rx) = mpsc::unbounded_channel();
			handle
				.state
				.connections
				.lock()
				.insert(id.into(), Connection {
					generation: id.into(),
					capabilities: Vec::new(),
					negotiation: Negotiation::Negotiated,
					delivered: None,
					provider_credential: Some(id.into()),
					queued_directed_frames: Arc::new(AtomicUsize::new(0)),
					tx,
				});
			rx
		});
		handle.set_provider_human_reply_credentials(vec!["shared".into()]);
		let connections = handle.state.connections.lock();
		let removed = connections.get("removed").unwrap();
		assert_eq!(removed.provider_credential, None);
		let shared = connections.get("shared").unwrap();
		assert_eq!(shared.provider_credential.as_deref(), Some("shared"));
		drop(connections);
		channels.iter_mut().for_each(|rx| rx.close());
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn obsolete_verified_proof_after_replacement_cannot_answer_provider_ask() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		config.set_provider_human_reply_credentials(vec!["old".into()]);
		let handle = start(config).await.unwrap();
		let mut replies = handle.take_reply_receiver().expect("forward receiver");
		let mut ws = connect(&handle, "secret").await;
		let connection_id = next_server_hello(&mut ws)
			.await
			.connection_id
			.expect("connection id");
		wait_for_clients(&handle, 1).await;

		let proof = provider_human_reply_proof("old", "secret", &connection_id).expect("proof");
		let verified = handle
			.state
			.verify_provider_proof(&connection_id, &proof)
			.expect("proof verifies under old credentials");

		// Replacement lands after proof verification and before attestation
		// installation: an obsolete proof must not restore removed provenance.
		handle.set_provider_human_reply_credentials(vec!["new".into()]);
		assert!(
			!handle
				.state
				.install_provider_attestation(&connection_id, &verified),
			"proof verified under an obsolete credential generation must not install"
		);
		assert_eq!(
			handle
				.state
				.connections
				.lock()
				.get(&connection_id)
				.and_then(|connection| connection.provider_credential.clone()),
			None
		);

		handle
			.try_register_ask_with_provider_human_reply(ask("a1"), true, true)
			.expect("register ask");
		assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::ActionNeeded(_)));

		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::Reply(Reply {
				id:              "a1".into(),
				answer:          ReplyAnswer::Index(0),
				token:           "secret".into(),
				idempotency_key: None,
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ReplyRejected(ReplyRejected { id, reason: RejectReason::Unauthorized })
				if id == "a1"
		));
		assert!(
			replies.try_recv().is_err(),
			"stale connection must not claim a provider-human reply"
		);
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn broadcast_shares_large_message_across_subscribers() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut a = handle.state.tx.subscribe();
		let mut b = handle.state.tx.subscribe();
		let message = ServerMessage::Pong(Pong { nonce: "x".repeat(128 * 1024) });
		let expected = serde_json::to_string(&message).unwrap();
		handle.push_frame(message).unwrap();
		let first = a.try_recv().unwrap();
		let second = b.try_recv().unwrap();
		assert!(Arc::ptr_eq(&first, &second));
		assert_eq!(serde_json::to_string(second.as_ref()).unwrap(), expected);
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn queued_delivery_shares_payload_but_keeps_independent_receipts() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let [mut a, mut b] = ["a", "b"].map(|id| {
			let (tx, rx) = mpsc::unbounded_channel();
			handle
				.state
				.connections
				.lock()
				.insert(id.into(), Connection {
					generation: id.into(),
					capabilities: Vec::new(),
					negotiation: Negotiation::Negotiated,
					delivered: None,
					provider_credential: None,
					queued_directed_frames: Arc::new(AtomicUsize::new(0)),
					tx,
				});
			rx
		});
		let message = ServerMessage::Pong(Pong { nonce: "x".repeat(128 * 1024) });
		let delivery = handle.push_frame_and_wait(message, Duration::from_secs(2));
		let writers = async {
			let DirectCommand::Deliver(first, Some(ack_a)) = a.try_recv().unwrap() else {
				panic!("missing first delivery");
			};
			let DirectCommand::Deliver(second, Some(ack_b)) = b.try_recv().unwrap() else {
				panic!("missing second delivery");
			};
			assert!(Arc::ptr_eq(&first, &second));
			ack_a.send(true).unwrap();
			ack_b.send(false).unwrap();
		};
		let (result, ()) = tokio::join!(biased; delivery, writers);
		assert!(!result.unwrap());
		handle.stop_and_wait().await;
	}

	async fn partial_handshake(handle: &ServerHandle) -> TcpStream {
		let mut stream = TcpStream::connect(handle.addr()).await.unwrap();
		stream
			.write_all(b"GET /?token=secret HTTP/1.1\r\nHost: localhost\r\n")
			.await
			.unwrap();
		stream
	}

	async fn observe_preauth_capacity(stalled: &mut Vec<TcpStream>, handle: &ServerHandle) {
		let mut byte = [0_u8; 1];
		for _ in 0..PREAUTH_HANDSHAKE_TASKS {
			let mut probe = TcpStream::connect(handle.addr()).await.unwrap();
			match timeout(Duration::from_millis(50), probe.read(&mut byte)).await {
				Ok(Ok(0) | Err(_)) => return,
				Ok(Ok(_)) => panic!("pre-auth connection returned unexpected bytes"),
				Err(_) => stalled.push(probe),
			}
		}
		panic!("pre-auth capacity was not observed within bounded probes");
	}

	#[tokio::test]
	async fn preauth_capacity_drops_excess_and_recovers_after_deadline() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut stalled = Vec::new();
		for _ in 0..PREAUTH_HANDSHAKE_TASKS {
			stalled.push(partial_handshake(&handle).await);
		}
		observe_preauth_capacity(&mut stalled, &handle).await;

		tokio::time::sleep(HANDSHAKE_DEADLINE + Duration::from_millis(100)).await;
		let mut expired = stalled
			.pop()
			.expect("at least one admitted partial handshake");
		let mut byte = [0_u8; 1];
		assert!(
			matches!(
				timeout(Duration::from_secs(1), expired.read(&mut byte)).await,
				Ok(Ok(0) | Err(_))
			),
			"the original partial socket must close at the handshake deadline",
		);
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		drop(stalled);
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn legitimate_partial_handshake_can_finish_just_before_deadline() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut stream = partial_handshake(&handle).await;
		tokio::time::sleep(HANDSHAKE_DEADLINE.saturating_sub(Duration::from_millis(500))).await;
		stream
			.write_all(
				b"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
			)
			.await
			.unwrap();
		let mut response = [0_u8; 512];
		let read = timeout(Duration::from_secs(1), stream.read(&mut response))
			.await
			.expect("valid partial handshake completes before the deadline")
			.expect("valid partial handshake response");
		assert!(String::from_utf8_lossy(&response[..read]).starts_with("HTTP/1.1 101"));
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn authenticated_connection_survives_handshake_deadline() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		tokio::time::sleep(HANDSHAKE_DEADLINE + Duration::from_millis(100)).await;
		ws.send(Message::Ping(Vec::new())).await.unwrap();
		let pong = timeout(Duration::from_secs(1), ws.next())
			.await
			.expect("authenticated connection remains live")
			.expect("websocket remains open")
			.expect("pong frame");
		assert!(matches!(pong, Message::Pong(_)));
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn bad_token_handshake_releases_preauth_capacity() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut stalled = Vec::new();
		for _ in 0..PREAUTH_HANDSHAKE_TASKS {
			stalled.push(partial_handshake(&handle).await);
		}
		observe_preauth_capacity(&mut stalled, &handle).await;
		drop(
			stalled
				.pop()
				.expect("one admitted partial handshake can release its slot"),
		);

		let url = format!("ws://{}/?token=wrong", handle.addr());
		let error = timeout(Duration::from_secs(1), async {
			loop {
				if let Err(error @ tokio_tungstenite::tungstenite::Error::Http(_)) =
					connect_async(&url).await
				{
					break error;
				}
				tokio::task::yield_now().await;
			}
		})
		.await
		.expect("bad-token handshake must enter the released admission slot");
		assert!(
			matches!(error, tokio_tungstenite::tungstenite::Error::Http(response) if response.status() == StatusCode::UNAUTHORIZED)
		);

		let valid_url = format!("ws://{}/?token=secret", handle.addr());
		let mut ws = timeout(Duration::from_secs(1), async {
			loop {
				if let Ok((ws, _response)) = connect_async(&valid_url).await {
					break ws;
				}
				tokio::task::yield_now().await;
			}
		})
		.await
		.expect("bad-token handshake must release its admission slot");
		next_server_hello(&mut ws).await;
		drop(stalled);
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn authenticated_connections_are_not_subject_to_preauth_capacity() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut connections = Vec::new();
		for _ in 0..65 {
			let mut ws = connect(&handle, "secret").await;
			next_server_hello(&mut ws).await;
			connections.push(ws);
		}
		assert_eq!(connections.len(), 65);
		assert_eq!(handle.client_count(), 65);
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn awaited_stop_joins_split_handshake_and_connection_tasks() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let half_open = partial_handshake(&handle).await;
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;

		timeout(CONNECTION_JOIN_GRACE + Duration::from_secs(1), handle.stop_and_wait())
			.await
			.expect("shutdown joins split handshake and connection tasks");
		drop(half_open);
		assert_eq!(handle.client_count(), 0);
	}

	#[test]
	fn directed_frame_reservations_are_bounded_and_reusable() {
		let queued = AtomicUsize::new(0);
		for _ in 0..MAX_QUEUED_DIRECTED_FRAMES {
			assert!(reserve_directed_frame(&queued));
		}
		assert!(!reserve_directed_frame(&queued));
		assert_eq!(queued.load(Ordering::Relaxed), MAX_QUEUED_DIRECTED_FRAMES);

		release_directed_frame(&queued);
		assert!(reserve_directed_frame(&queued));
		assert_eq!(queued.load(Ordering::Relaxed), MAX_QUEUED_DIRECTED_FRAMES);
	}

	#[tokio::test]
	async fn directed_send_rejects_a_full_connection_writer_backlog() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let (tx, mut rx) = mpsc::unbounded_channel::<DirectCommand>();
		let queued = Arc::new(AtomicUsize::new(0));
		handle
			.state
			.connections
			.lock()
			.insert("slow".into(), Connection {
				generation: "generation".into(),
				capabilities: Vec::new(),
				negotiation: Negotiation::Negotiated,
				delivered: None,
				provider_credential: None,
				queued_directed_frames: Arc::clone(&queued),
				tx,
			});

		for id in 0..MAX_QUEUED_DIRECTED_FRAMES {
			assert!(
				handle
					.send_to("slow", format!(r#"{{"type":"query_response","id":"q{id}","ok":true}}"#),)
					.is_ok()
			);
		}
		assert!(
			handle
				.send_to("slow", r#"{"type":"query_response","id":"overflow","ok":true}"#.into(),)
				.is_err()
		);
		assert_eq!(queued.load(Ordering::Relaxed), MAX_QUEUED_DIRECTED_FRAMES);

		let DirectCommand::DirectedFrame { .. } = rx.recv().await.expect("queued directed frame")
		else {
			panic!("expected directed frame");
		};
		release_directed_frame(&queued);
		assert!(
			handle
				.send_to("slow", r#"{"type":"query_response","id":"recovered","ok":true}"#.into(),)
				.is_ok()
		);
		handle.stop();
	}

	#[tokio::test]
	async fn directed_delivery_diagnostics_identify_each_rejection_cause() {
		fn assert_context(
			error: &DirectedDeliveryError,
			cause: DirectedDeliveryErrorKind,
			connection_id: &str,
			frame_kind: &str,
			frame_bytes: usize,
		) {
			let diagnostic = error.to_string();
			assert!(diagnostic.contains(&format!("cause={cause}")));
			assert!(diagnostic.contains("sessionId=session-5758"));
			assert!(diagnostic.contains(&format!("connectionId={connection_id}")));
			assert!(diagnostic.contains(&format!("frameKind={frame_kind}")));
			assert!(diagnostic.contains(&format!("frameBytes={frame_bytes}")));
		}

		let handle = start(ServerConfig::new("session-5758", "secret"))
			.await
			.unwrap();
		let invalid_json = "{";
		let invalid = handle
			.send_to("missing", invalid_json.into())
			.expect_err("malformed JSON must be rejected");
		assert_context(
			&invalid,
			DirectedDeliveryErrorKind::InvalidFrame,
			"missing",
			"invalid",
			invalid_json.len(),
		);

		let oversized_json = format!(
			r#"{{"type":"query_response","id":"oversized","ok":true,"result":"{}"}}"#,
			"x".repeat(RESPONSE_CEILING_BYTES),
		);
		let oversized_bytes = oversized_json.len();
		let oversized_with_receipt_json = oversized_json.clone();
		let oversized = handle
			.send_to("missing", oversized_json)
			.expect_err("oversized JSON must be rejected");
		assert_context(
			&oversized,
			DirectedDeliveryErrorKind::OversizedFrame,
			"missing",
			OVERSIZED_DIRECTED_FRAME_KIND,
			oversized_bytes,
		);
		let oversized_with_receipt = handle
			.send_to_with_receipt("missing", oversized_with_receipt_json)
			.expect_err("oversized JSON must be rejected before receipt parsing");
		assert_context(
			&oversized_with_receipt,
			DirectedDeliveryErrorKind::OversizedFrame,
			"missing",
			OVERSIZED_DIRECTED_FRAME_KIND,
			oversized_bytes,
		);

		let (unauthorized_tx, _unauthorized_rx) = mpsc::unbounded_channel();
		let unauthorized_queue = Arc::new(AtomicUsize::new(0));
		handle
			.state
			.connections
			.lock()
			.insert("unauthorized".into(), Connection {
				generation:             "generation".into(),
				capabilities:           Vec::new(),
				negotiation:            Negotiation::Negotiated,
				delivered:              None,
				provider_credential:    None,
				queued_directed_frames: Arc::clone(&unauthorized_queue),
				tx:                     unauthorized_tx,
			});
		let unauthorized_json =
			r#"{"type":"tool_activity","toolCallId":"call-1","toolName":"read","phase":"started"}"#;
		let unauthorized = handle
			.send_to("unauthorized", unauthorized_json.into())
			.expect_err("capability-gated JSON must be rejected");
		assert_context(
			&unauthorized,
			DirectedDeliveryErrorKind::Unauthorized,
			"unauthorized",
			"tool_activity",
			unauthorized_json.len(),
		);

		let (backlog_tx, _backlog_rx) = mpsc::unbounded_channel();
		let backlog_queue = Arc::new(AtomicUsize::new(0));
		handle
			.state
			.connections
			.lock()
			.insert("backlog".into(), Connection {
				generation:             "generation".into(),
				capabilities:           vec![capabilities::TOOL_ACTIVITY_V1.into()],
				negotiation:            Negotiation::Negotiated,
				delivered:              None,
				provider_credential:    None,
				queued_directed_frames: Arc::clone(&backlog_queue),
				tx:                     backlog_tx,
			});
		let backlog_json = r#"{"type":"query_response","id":"backlog","ok":true}"#;
		for _ in 0..MAX_QUEUED_DIRECTED_FRAMES {
			handle
				.send_to("backlog", backlog_json.into())
				.expect("backlog fixture should accept its bounded capacity");
		}
		let backlog = handle
			.send_to("backlog", backlog_json.into())
			.expect_err("full writer backlog must be rejected");
		assert_context(
			&backlog,
			DirectedDeliveryErrorKind::WriterBacklogFull,
			"backlog",
			"query_response",
			backlog_json.len(),
		);
		assert!(backlog.to_string().contains("backlogDepth=256"));

		let unavailable_json = r#"{"type":"query_response","id":"unavailable","ok":true}"#;
		let unavailable = handle
			.send_to("unavailable", unavailable_json.into())
			.expect_err("missing connection must be rejected");
		assert_context(
			&unavailable,
			DirectedDeliveryErrorKind::ConnectionUnavailable,
			"unavailable",
			"query_response",
			unavailable_json.len(),
		);

		handle.stop();
	}

	#[test]
	fn lone_surrogate_escapes_become_replacement_characters_without_changing_length() {
		// `JSON.stringify("한글 \uD83E")` keeps the Korean text raw and escapes the
		// unpaired high surrogate; a valid pair stays an escaped pair.
		let json = r#"{"type":"event","text":"한글 \ud83e","low":"\uDD9E!","pair":"\ud83e\udd9e","literal":"\\ud83e","key\ud800":1}"#;
		let normalized = replace_lone_surrogate_escapes(json.to_owned());
		assert_eq!(normalized.len(), json.len());
		assert_eq!(
			normalized,
			r#"{"type":"event","text":"한글 \ufffd","low":"\ufffd!","pair":"\ud83e\udd9e","literal":"\\ud83e","key\ufffd":1}"#
		);
		let value: serde_json::Value = serde_json::from_str(&normalized).expect("well-formed JSON");
		assert_eq!(value["text"], "한글 \u{fffd}");
		assert_eq!(value["pair"], "\u{1f99e}");
		assert_eq!(value["literal"], "\\ud83e");
		let clean = r#"{"type":"event","text":"한글 \ud83e\udd9e"}"#;
		assert_eq!(replace_lone_surrogate_escapes(clean.to_owned()), clean);
	}

	#[tokio::test]
	async fn directed_send_delivers_multibyte_frames_with_lone_surrogates() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		let connection_id = next_server_hello(&mut ws)
			.await
			.connection_id
			.expect("connection id");
		wait_for_clients(&handle, 1).await;
		// The #7867 frame: ~6 KB of Korean progress text whose streamed snapshot
		// ends in half of an astral character.
		let text = "한국어 응답 ".repeat(500);
		let json = format!(
			r#"{{"type":"event","kind":"message_update","payload":{{"text":"{text}\ud83e"}}}}"#
		);
		assert!(json.len() > 6_000);
		handle
			.send_to(&connection_id, json.clone())
			.expect("a frame with a lone surrogate escape is deliverable");
		let delivered = loop {
			let Ok(Some(Ok(Message::Text(frame)))) =
				tokio::time::timeout(Duration::from_secs(2), ws.next()).await
			else {
				panic!("directed frame was not delivered");
			};
			if frame.contains("message_update") {
				break frame;
			}
		};
		assert_eq!(delivered.len(), json.len());
		let value: serde_json::Value = serde_json::from_str(&delivered).expect("well-formed frame");
		assert_eq!(value["payload"]["text"], format!("{text}\u{fffd}"));
		let receipt = handle.send_to_with_receipt(&connection_id, json);
		assert!(receipt.is_ok(), "receipt delivery must accept the same frame");
		handle.stop();
	}

	#[test]
	fn receipt_digest_matches_only_the_positioned_identity_prerequisite() {
		let raw = r#"{"type":"identity_header","sessionId":"s","repo":"gajae-code","branch":"dev","machine":"test"}"#;
		let positioned = r#"{"type":"event","generation":7,"seq":9,"kind":"identity_header","payload":{"machine":"test","branch":"dev","repo":"gajae-code","sessionId":"s","type":"identity_header"}}"#;
		let stale = r#"{"type":"event","generation":7,"seq":8,"kind":"identity_header","payload":{"type":"identity_header","sessionId":"s","repo":"gajae-code","branch":"stale","machine":"test"}}"#;
		let mislabeled = r#"{"type":"event","generation":7,"seq":9,"kind":"activity","payload":{"type":"identity_header","sessionId":"s","repo":"gajae-code","branch":"dev","machine":"test"}}"#;

		let raw_digest = directed_prerequisite_digest(raw).expect("raw identity digest");
		assert_eq!(
			raw_digest,
			directed_prerequisite_digest(positioned).expect("positioned identity digest")
		);
		assert_ne!(raw_digest, directed_prerequisite_digest(stale).expect("stale identity digest"));
		assert_ne!(
			raw_digest,
			directed_prerequisite_digest(mislabeled).expect("mislabeled event digest")
		);
	}

	#[tokio::test]
	async fn directed_receipt_queues_idle_behind_the_exact_positioned_generation() {
		use crate::protocol::IdentityHeader;
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		let connection_id = next_server_hello(&mut ws)
			.await
			.connection_id
			.expect("connection id");
		wait_for_clients(&handle, 1).await;
		let identity = ServerMessage::IdentityHeader(IdentityHeader {
			session_id: "s".into(),
			repo:       "gajae-code".into(),
			branch:     "dev".into(),
			machine:    "test".into(),
			title:      None,
		});
		let receipt = handle
			.send_to_with_receipt(
				&connection_id,
				serde_json::to_string(&identity).expect("identity serialization"),
			)
			.expect("positioned identity receipt");
		let outcome = handle
			.queue_idle_after_directed(identity, &[receipt], idle("ordered-idle"))
			.expect("dependent idle scheduling");
		assert_eq!(outcome.status, DependentIdleDeliveryStatus::Queued);
		assert_eq!(outcome.recipient_count, 1);
		assert_eq!(outcome.queued_count, 1);

		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::IdentityHeader(IdentityHeader { session_id, .. }) if session_id == "s"
		));
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ActionNeeded(needed)
				if needed.kind == ActionKind::Idle && needed.id == "ordered-idle"
		));
		handle.stop();
	}

	#[tokio::test]
	async fn directed_receipt_gives_a_late_joiner_its_raw_prerequisite_before_idle() {
		use crate::protocol::IdentityHeader;
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut positioned = connect(&handle, "secret").await;
		let positioned_id = next_server_hello(&mut positioned)
			.await
			.connection_id
			.expect("positioned connection id");
		wait_for_clients(&handle, 1).await;

		let identity = ServerMessage::IdentityHeader(IdentityHeader {
			session_id: "s".into(),
			repo:       "gajae-code".into(),
			branch:     "dev".into(),
			machine:    "test".into(),
			title:      None,
		});
		let receipt = handle
			.send_to_with_receipt(
				&positioned_id,
				serde_json::to_string(&identity).expect("identity serialization"),
			)
			.expect("positioned identity receipt");

		let mut late = connect(&handle, "secret").await;
		next_server_hello(&mut late).await;
		wait_for_clients(&handle, 2).await;
		let outcome = handle
			.queue_idle_after_directed(identity, &[receipt], idle("late-idle"))
			.expect("mixed cohort scheduling");
		assert_eq!(outcome.status, DependentIdleDeliveryStatus::Queued);
		assert_eq!(outcome.recipient_count, 2);

		for ws in [&mut positioned, &mut late] {
			assert!(matches!(
				next_server_msg(ws).await,
				ServerMessage::IdentityHeader(IdentityHeader { session_id, .. }) if session_id == "s"
			));
			assert!(matches!(
				next_server_msg(ws).await,
				ServerMessage::ActionNeeded(needed)
					if needed.kind == ActionKind::Idle && needed.id == "late-idle"
			));
		}
		handle.stop();
	}

	#[tokio::test]
	async fn mismatched_prerequisite_and_replaced_generation_cannot_consume_a_receipt() {
		use crate::protocol::IdentityHeader;
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let (tx, mut rx) = mpsc::unbounded_channel::<DirectCommand>();
		let queued = Arc::new(AtomicUsize::new(0));
		handle
			.state
			.connections
			.lock()
			.insert("same-id".into(), Connection {
				generation: "old".into(),
				capabilities: Vec::new(),
				negotiation: Negotiation::Negotiated,
				delivered: None,
				provider_credential: None,
				queued_directed_frames: Arc::clone(&queued),
				tx,
			});
		let identity = ServerMessage::IdentityHeader(IdentityHeader {
			session_id: "s".into(),
			repo:       "gajae-code".into(),
			branch:     "dev".into(),
			machine:    "test".into(),
			title:      None,
		});
		let receipt = handle
			.send_to_with_receipt(
				"same-id",
				serde_json::to_string(&identity).expect("identity serialization"),
			)
			.expect("old generation receipt");
		let mismatched_receipt = handle
			.send_to_with_receipt(
				"same-id",
				serde_json::to_string(&ServerMessage::IdentityHeader(IdentityHeader {
					session_id: "s".into(),
					repo:       "gajae-code".into(),
					branch:     "stale".into(),
					machine:    "test".into(),
					title:      None,
				}))
				.expect("mismatched identity serialization"),
			)
			.expect("mismatched prerequisite receipt");
		assert_eq!(
			handle.queue_idle_after_directed(
				identity.clone(),
				&[mismatched_receipt],
				idle("mismatched-idle"),
			),
			Err(PushFrameError::DeliveryReceiptInvalid),
		);
		let mut forged: DirectedDeliveryReceipt =
			serde_json::from_str(&receipt).expect("receipt payload");
		forged.generation = "forged".into();
		assert_eq!(
			handle.queue_idle_after_directed(
				identity.clone(),
				&[serde_json::to_string(&forged).expect("forged receipt serialization")],
				idle("forged-idle"),
			),
			Err(PushFrameError::DeliveryReceiptInvalid),
		);
		handle
			.state
			.connections
			.lock()
			.get_mut("same-id")
			.expect("connection")
			.generation = "replacement".into();

		let outcome = handle
			.queue_idle_after_directed(identity, &[receipt], idle("stale-idle"))
			.expect("stale receipt is a safe no-op");
		assert_eq!(outcome.status, DependentIdleDeliveryStatus::NoRecipients);
		for _ in 0..2 {
			assert!(matches!(rx.recv().await, Some(DirectCommand::DirectedFrame { .. })));
			release_directed_frame(&queued);
		}
		assert!(rx.try_recv().is_err());
		handle.stop();
	}

	#[tokio::test]
	async fn saturated_cohort_rejects_repeated_dependent_idle_without_queue_growth() {
		use crate::protocol::IdentityHeader;
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let (tx, mut rx) = mpsc::unbounded_channel::<DirectCommand>();
		let queued = Arc::new(AtomicUsize::new(0));
		handle
			.state
			.connections
			.lock()
			.insert("slow".into(), Connection {
				generation: "generation".into(),
				capabilities: Vec::new(),
				negotiation: Negotiation::Negotiated,
				delivered: None,
				provider_credential: None,
				queued_directed_frames: Arc::clone(&queued),
				tx,
			});
		for id in 0..(MAX_QUEUED_DIRECTED_FRAMES - 1) {
			assert!(
				handle
					.send_to("slow", format!(r#"{{"type":"query_response","id":"q{id}","ok":true}}"#),)
					.is_ok()
			);
		}
		let identity = ServerMessage::IdentityHeader(IdentityHeader {
			session_id: "s".into(),
			repo:       "gajae-code".into(),
			branch:     "dev".into(),
			machine:    "test".into(),
			title:      None,
		});
		let raw_outcome = handle
			.queue_idle_after_directed(identity.clone(), &[], idle("raw-saturated"))
			.expect("255-frame raw rejection");
		assert_eq!(raw_outcome.status, DependentIdleDeliveryStatus::Rejected);
		assert_eq!(queued.load(Ordering::Relaxed), MAX_QUEUED_DIRECTED_FRAMES - 1);
		let receipt = handle
			.send_to_with_receipt(
				"slow",
				serde_json::to_string(&identity).expect("identity serialization"),
			)
			.expect("256th reservation");
		assert!(
			handle
				.send_to_with_receipt(
					"slow",
					serde_json::to_string(&identity).expect("identity serialization"),
				)
				.is_err()
		);

		for sequence in 0..8 {
			let outcome = handle
				.queue_idle_after_directed(
					identity.clone(),
					std::slice::from_ref(&receipt),
					idle(&format!("saturated-{sequence}")),
				)
				.expect("bounded rejection");
			assert_eq!(outcome.status, DependentIdleDeliveryStatus::Rejected);
			assert_eq!(outcome.queued_count, 0);
			assert_eq!(queued.load(Ordering::Relaxed), MAX_QUEUED_DIRECTED_FRAMES);
		}
		for _ in 0..MAX_QUEUED_DIRECTED_FRAMES {
			assert!(matches!(rx.recv().await, Some(DirectCommand::DirectedFrame { .. })));
			release_directed_frame(&queued);
		}
		assert!(rx.try_recv().is_err());
		handle.stop();
	}

	fn run_paused_test(test: impl std::future::Future<Output = ()>) {
		let _time_guard = PAUSED_TIME_TEST_LOCK.lock();
		tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.start_paused(true)
			.build()
			.expect("paused Tokio runtime")
			.block_on(async {
				// A perpetually runnable task prevents Tokio from automatically
				// advancing mocked time while the test is waiting on socket I/O.
				let keep_runtime_busy = tokio::spawn(async {
					loop {
						tokio::task::yield_now().await;
					}
				});
				test.await;
				keep_runtime_busy.abort();
				let _ = keep_runtime_busy.await;
			});
	}

	#[tokio::test]
	async fn stalled_connection_tasks_are_aborted_after_shutdown_grace() {
		let mut handshakes = JoinSet::new();
		handshakes.spawn(async { std::future::pending::<()>().await });
		let mut connections = JoinSet::new();
		connections.spawn(async { std::future::pending::<()>().await });
		tokio::time::timeout(
			CONNECTION_JOIN_GRACE + Duration::from_secs(1),
			join_connection_tasks(&mut handshakes, &mut connections),
		)
		.await
		.expect("connection joins must remain bounded");
		assert!(handshakes.is_empty());
		assert!(connections.is_empty());
	}

	#[tokio::test]
	async fn aborted_connection_task_removes_state_and_notifies_close() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut close_rx = handle.take_close_receiver().expect("close receiver");
		let (tx, _rx) = mpsc::unbounded_channel();
		let connection_id = "aborted-connection".to_owned();
		handle
			.state
			.connections
			.lock()
			.insert(connection_id.clone(), Connection {
				generation: "generation".into(),
				capabilities: Vec::new(),
				negotiation: Negotiation::Negotiated,
				delivered: None,
				provider_credential: None,
				queued_directed_frames: Arc::new(AtomicUsize::new(0)),
				tx,
			});

		let cleanup = ConnectionCleanup::new(
			Arc::clone(&handle.state),
			connection_id.clone(),
			"generation".into(),
		);
		let task = tokio::spawn(async move {
			let _cleanup = cleanup;
			std::future::pending::<()>().await;
		});
		task.abort();
		assert!(task.await.expect_err("aborted task").is_cancelled());
		assert!(!handle.state.connections.lock().contains_key(&connection_id));
		assert_eq!(close_rx.recv().await.as_deref(), Some("aborted-connection"));
		handle.stop_and_wait().await;
	}

	fn ask(id: &str) -> ActionNeeded {
		ActionNeeded {
			id:                id.into(),
			kind:              ActionKind::Ask,
			session_id:        "s".into(),
			question:          Some("Proceed?".into()),
			options:           Some(vec!["Yes".into(), "No".into()]),
			recommended_index: None,
			controls:          vec![],
			summary:           None,
		}
	}

	fn controlled_ask(id: &str) -> ActionNeeded {
		let mut needed = ask(id);
		needed.controls = vec![AskControl {
			id:      "navigation_forward".into(),
			kind:    "navigation".into(),
			label:   "Continue".into(),
			enabled: true,
		}];
		needed
	}

	fn idle(id: &str) -> ActionNeeded {
		ActionNeeded {
			id:                id.into(),
			kind:              ActionKind::Idle,
			session_id:        "s".into(),
			question:          None,
			options:           None,
			recommended_index: None,
			controls:          vec![],
			summary:           Some("idle".into()),
		}
	}

	async fn send_hello(
		ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
		capabilities: Vec<String>,
	) {
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::Hello(ClientHello {
				protocol_version: PROTOCOL_VERSION,
				capabilities,
			}))
			.unwrap(),
		))
		.await
		.unwrap();
	}

	async fn next_server_msg<S>(read: &mut S) -> ServerMessage
	where
		S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
	{
		loop {
			let msg = tokio::time::timeout(std::time::Duration::from_secs(2), read.next())
				.await
				.expect("timed out waiting for server message")
				.expect("stream closed")
				.expect("ws error");
			if let Message::Text(t) = msg {
				return serde_json::from_str(t.as_str()).expect("valid server message");
			}
		}
	}

	async fn next_server_msg_after_delivery<S>(read: &mut S) -> ServerMessage
	where
		S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
	{
		let msg = read
			.next()
			.await
			.expect("stream closed before controlled delivery")
			.expect("websocket error before controlled delivery");
		let Message::Text(text) = msg else {
			panic!("expected text controlled delivery, got {msg:?}");
		};
		serde_json::from_str(text.as_str()).expect("valid controlled delivery")
	}

	async fn next_server_hello<S>(read: &mut S) -> ServerHello
	where
		S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
	{
		match next_server_msg(read).await {
			ServerMessage::Hello(hello) => {
				assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
				assert!(
					hello
						.capabilities
						.contains(&capabilities::CLIENT_PING_PONG.into())
				);
				hello
			},
			other => panic!("expected hello, got {other:?}"),
		}
	}

	async fn connect(
		handle: &ServerHandle,
		token: &str,
	) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>> {
		let url = format!("ws://{}/?token={}", handle.addr(), token);
		let (ws, _resp) = connect_async(url).await.expect("connect");
		ws
	}

	async fn wait_for_controlled_delivery(handle: &ServerHandle) {
		for _ in 0..200 {
			if handle.state.connections.lock().values().any(|connection| {
				connection.negotiation == Negotiation::TimedOut
					&& matches!(
						connection.delivered,
						Some(Delivered { presentation: Presentation::Unavailable, .. })
					)
			}) {
				return;
			}
			tokio::task::yield_now().await;
		}
		panic!("controlled ask was not delivered after hello timeout");
	}

	#[test]
	fn master_capability_verify_is_a_v3_frame() {
		assert!(is_v3_frame(r#"{"type":"master_capability_verify","id":"verify-1"}"#));
		assert!(is_v3_frame(r#"{"type":"event_replay","id":"replay-1"}"#));
		// Prepared-session activation is a v3 session frame: the transport must
		// forward it to the host instead of dropping it as an unknown message.
		assert!(is_v3_frame(r#"{"type":"session_activate","id":"activate-1"}"#));
		assert!(is_v3_frame(r#"{"type":"reverse_update","id":"r1"}"#));
		assert!(!is_v3_frame(r#"{"type":"user_message","id":"inbound-1"}"#));
	}

	#[test]
	fn parent_capability_verify_is_a_v3_frame() {
		assert!(is_v3_frame(r#"{"type":"parent_capability_verify","id":"verify-parent"}"#));
		assert!(!is_v3_frame(r#"{"type":"parent_capability_verify_result"}"#));
		assert!(!is_v3_frame(r#"{"type":null}"#));
		assert!(!is_v3_frame("invalid json"));
	}

	fn context_install_fixture() -> serde_json::Value {
		serde_json::json!({
			"type": "inherited_context_install", "id": "child-01234567890",
			"binding": { "childId": "child-01234567890", "leaseId": "lease-01234567890", "grantEpoch": "epoch-01234567890" },
			"context": { "version": 2, "agentDir": "/tmp/agent", "auth": "persisted", "authStore": "a".repeat(64), "credentialRowId": 7, "enableMcpAutoload": false, "modelId": "provider/model", "tools": ["read", "custom:tool-name", "mcp__remote_read"], "mcpTools": { "mcp__remote_read": "c".repeat(64) }, "readOnly": true, "plan": false, "processExecution": true },
			"signature": "b".repeat(64)
		})
	}

	#[test]
	fn inherited_context_install_accepts_legacy_v1_shape_without_execution_authority() {
		let mut legacy = context_install_fixture();
		legacy["context"]["version"] = serde_json::json!(1);
		legacy["context"]
			.as_object_mut()
			.unwrap()
			.remove("processExecution");
		assert!(is_v3_frame(&legacy.to_string()));
		let mut result = serde_json::json!({"type": "parent_capability_verify_result", "id": "verify", "ok": true, "nonce": "nonce", "epoch": "epoch", "context": legacy["context"].clone()});
		assert!(validate_directed_frame(result.to_string()).is_some());
		result["context"]["processExecution"] = serde_json::json!(true);
		assert!(validate_directed_frame(result.to_string()).is_none());
	}

	#[test]
	fn inherited_context_install_requires_version_for_changed_shape() {
		let valid = context_install_fixture();
		let mut v1_with_execution = valid.clone();
		v1_with_execution["context"]["version"] = serde_json::json!(1);
		assert!(!is_v3_frame(&v1_with_execution.to_string()));

		let mut v2_without_execution = valid;
		v2_without_execution["context"]
			.as_object_mut()
			.unwrap()
			.remove("processExecution");
		assert!(!is_v3_frame(&v2_without_execution.to_string()));
	}

	#[test]
	fn inherited_context_install_validates_exact_wire_shape() {
		let valid = context_install_fixture();
		assert!(is_v3_frame(&valid.to_string()));
		for field in ["id", "binding", "context", "signature"] {
			let mut frame = valid.clone();
			frame.as_object_mut().unwrap().remove(field);
			assert!(!is_v3_frame(&frame.to_string()), "missing {field}");
		}
		for pointer in ["", "/binding", "/context"] {
			for key in ["extra", "apiKey", "privateKey", "accessToken", "credentials"] {
				let mut frame = valid.clone();
				frame
					.pointer_mut(pointer)
					.unwrap()
					.as_object_mut()
					.unwrap()
					.insert(key.into(), serde_json::json!("secret"));
				assert!(!is_v3_frame(&frame.to_string()), "extra key {key} at {pointer}");
			}
		}
		for pointer in [
			"/context/agentDir",
			"/context/authStore",
			"/context/modelId",
			"/context/tools",
			"/context/mcpTools",
			"/binding/childId",
			"/signature",
		] {
			let mut frame = valid.clone();
			*frame.pointer_mut(pointer).unwrap() = serde_json::json!({"apiKey": "secret"});
			assert!(!is_v3_frame(&frame.to_string()), "secret object at {pointer}");
		}
		for locator in [
			"a".repeat(63),
			"a".repeat(65),
			"A".repeat(64),
			"/tmp/auth.json".into(),
			"sk-secret".into(),
			"g".repeat(64),
		] {
			let mut frame = valid.clone();
			frame["context"]["authStore"] = locator.into();
			assert!(!is_v3_frame(&frame.to_string()));
		}
		for (pointer, invalid) in [
			("/context/auth", serde_json::json!("apiKey")),
			("/context/version", serde_json::json!(3)),
			("/context/credentialRowId", serde_json::json!(0)),
			("/context/credentialRowId", serde_json::json!(-1)),
			("/context/credentialRowId", serde_json::json!(1.5)),
			("/context/credentialRowId", serde_json::json!("7")),
			("/context/credentialRowId", serde_json::json!(9_007_199_254_740_992_u64)),
			("/context/enableMcpAutoload", serde_json::json!("false")),
			("/context/readOnly", serde_json::json!("true")),
			("/context/plan", serde_json::json!(null)),
			("/context/processExecution", serde_json::json!("true")),
			("/context/tools", serde_json::json!(["read", {"token": "secret"}])),
			("/context/tools", serde_json::json!(["read tool"])),
			("/context/mcpTools", serde_json::json!([])),
			("/context/mcpTools", serde_json::json!({"mcp__remote_read": "secret"})),
			("/context/mcpTools", serde_json::json!({"mcp__remote read": "c".repeat(64)})),
			("/binding/leaseId", serde_json::json!("short")),
			("/signature", serde_json::json!("not-a-signature")),
		] {
			let mut frame = valid.clone();
			*frame.pointer_mut(pointer).unwrap() = invalid;
			assert!(!is_v3_frame(&frame.to_string()), "invalid {pointer}");
		}
	}

	#[test]
	fn inherited_context_validators_accept_true_only_disable_project_plugins() {
		for version in [1, 2] {
			let mut frame = context_install_fixture();
			frame["context"]["version"] = serde_json::json!(version);
			if version == 1 {
				frame["context"]
					.as_object_mut()
					.unwrap()
					.remove("processExecution");
			}
			let result = |context: &serde_json::Value| {
				serde_json::json!({
					"type": "parent_capability_verify_result",
					"id": "verify",
					"ok": true,
					"nonce": "nonce",
					"epoch": "epoch",
					"context": context,
				})
			};
			let mut install = frame.clone();
			install["context"]["disableProjectPlugins"] = serde_json::json!(true);
			assert!(is_v3_frame(&install.to_string()), "version {version} install");
			assert!(
				validate_directed_frame(result(&install["context"]).to_string()).is_some(),
				"version {version} verify"
			);

			let absent = &frame;
			assert!(is_v3_frame(&absent.to_string()), "version {version} absent");
			assert!(
				validate_directed_frame(result(&absent["context"]).to_string()).is_some(),
				"version {version} absent verify"
			);

			for invalid in [
				serde_json::json!(false),
				serde_json::json!("true"),
				serde_json::json!(1),
				serde_json::json!(null),
				serde_json::json!([]),
				serde_json::json!({}),
			] {
				let mut frame = frame.clone();
				frame["context"]["disableProjectPlugins"] = invalid.clone();
				assert!(
					!is_v3_frame(&frame.to_string()),
					"version {version} install accepted {invalid}"
				);
				assert!(
					validate_directed_frame(result(&frame["context"]).to_string()).is_none(),
					"version {version} verify accepted {invalid}"
				);
			}
		}
	}

	#[test]
	fn inherited_context_install_accepts_hosted_lineage_and_runtime_auth() {
		let mut persisted = context_install_fixture();
		persisted["context"]["rootSessionId"] = serde_json::json!("parent-01234567890");
		persisted["context"]["depth"] = serde_json::json!(2);
		persisted["context"]["clientOnlyCapabilities"] =
			serde_json::json!(["fs.readTextFile", "terminal"]);
		assert!(is_v3_frame(&persisted.to_string()));

		let mut runtime = context_install_fixture();
		runtime["context"]["auth"] = serde_json::json!("runtime");
		runtime["context"]["runtimeAuth"] = serde_json::json!({
			"algorithm": "aes-256-gcm",
			"iv": "a".repeat(16),
			"tag": "b".repeat(16),
			"ciphertext": "c".repeat(8),
		});
		runtime["context"]["rootSessionId"] = serde_json::json!("parent-01234567890");
		runtime["context"]["depth"] = serde_json::json!(0);
		runtime["context"]["clientOnlyCapabilities"] = serde_json::json!([]);
		assert!(is_v3_frame(&runtime.to_string()));

		let mut producer_runtime = runtime.clone();
		producer_runtime["context"]
			.as_object_mut()
			.unwrap()
			.remove("credentialRowId");
		assert!(is_v3_frame(&producer_runtime.to_string()));
		let producer_result = serde_json::json!({
			"type": "parent_capability_verify_result",
			"id": "verify",
			"ok": true,
			"nonce": "nonce",
			"epoch": "epoch",
			"context": producer_runtime["context"].clone(),
		});
		assert!(validate_directed_frame(producer_result.to_string()).is_some());

		let mut persisted_without_row = context_install_fixture();
		persisted_without_row["context"]
			.as_object_mut()
			.unwrap()
			.remove("credentialRowId");
		assert!(!is_v3_frame(&persisted_without_row.to_string()));
		let result = serde_json::json!({
			"type": "parent_capability_verify_result",
			"id": "verify",
			"ok": true,
			"nonce": "nonce",
			"epoch": "epoch",
			"context": runtime["context"].clone(),
		});
		assert!(validate_directed_frame(result.to_string()).is_some());

		let mut persisted_with_runtime_auth = context_install_fixture();
		persisted_with_runtime_auth["context"]["runtimeAuth"] =
			runtime["context"]["runtimeAuth"].clone();
		assert!(!is_v3_frame(&persisted_with_runtime_auth.to_string()));

		let mut large_runtime = context_install_fixture();
		large_runtime["context"]["auth"] = serde_json::json!("runtime");
		large_runtime["context"]["runtimeAuth"] = serde_json::json!({
			"algorithm": "aes-256-gcm",
			"iv": "a".repeat(16),
			"tag": "b".repeat(16),
			"ciphertext": "c".repeat(65_536),
		});
		assert!(is_v3_frame(&large_runtime.to_string()));
		large_runtime["context"]["runtimeAuth"]["ciphertext"] = serde_json::json!("c".repeat(65_537));
		assert!(!is_v3_frame(&large_runtime.to_string()));

		for (key, invalid) in [
			("/context/runtimeAuth", serde_json::json!(null)),
			("/context/runtimeAuth", serde_json::json!({"algorithm": "aes-256-gcm"})),
			(
				"/context/runtimeAuth",
				serde_json::json!({"algorithm": "aes-128-gcm", "iv": "a".repeat(16), "tag": "b".repeat(16), "ciphertext": "c".repeat(8)}),
			),
			(
				"/context/runtimeAuth",
				serde_json::json!({"algorithm": "aes-256-gcm", "iv": "a".repeat(15), "tag": "b".repeat(16), "ciphertext": "c".repeat(8)}),
			),
			(
				"/context/runtimeAuth",
				serde_json::json!({"algorithm": "aes-256-gcm", "iv": "a".repeat(16), "tag": "b".repeat(16), "ciphertext": "c".repeat(8), "extra": true}),
			),
			(
				"/context/runtimeAuth",
				serde_json::json!({"algorithm": "aes-256-gcm", "iv": "a".repeat(16), "tag": "b".repeat(16), "ciphertext": "bad+char"}),
			),
			("/context/rootSessionId", serde_json::json!("")),
			("/context/rootSessionId", serde_json::json!("x".repeat(257))),
			("/context/depth", serde_json::json!(-1)),
			("/context/depth", serde_json::json!(65)),
			("/context/clientOnlyCapabilities", serde_json::json!(null)),
			("/context/clientOnlyCapabilities", serde_json::json!("terminal")),
			("/context/clientOnlyCapabilities", serde_json::json!(["x".repeat(129)])),
			("/context/clientOnlyCapabilities", serde_json::json!(vec!["x"; 33])),
		] {
			let mut frame = runtime.clone();
			*frame.pointer_mut(key).unwrap() = invalid;
			assert!(!is_v3_frame(&frame.to_string()), "invalid {key}");
		}
		let mut missing_runtime_auth = runtime;
		missing_runtime_auth["context"]
			.as_object_mut()
			.unwrap()
			.remove("runtimeAuth");
		assert!(!is_v3_frame(&missing_runtime_auth.to_string()));
	}

	#[test]
	fn transcript_tool_arguments_are_not_private_frames() {
		let item = serde_json::json!({"role": "assistant", "content": [{
			"type": "toolCall", "id": "call", "name": "example",
			"arguments": {"type": "parent_capability_verify"}
		}]});
		let response = serde_json::json!({
			"type": "query_response", "id": "transcript.list", "ok": true,
			"result": {"page": {"items": [item]}}
		});
		let event = serde_json::json!({"type": "event", "generation": 1, "seq": 1,
			"payload": {"type": "message_end", "message": item}});
		let replay = serde_json::json!({"type": "event_replay_result", "id": "replay",
			"ok": true, "generation": 1, "lastSeq": 1, "events": [event]});
		for frame in [response, event, replay] {
			let json = frame.to_string();
			assert_eq!(validate_directed_frame(json.clone()).unwrap().0, json);
		}
	}

	#[test]
	fn parent_capability_refusal_policy_error_is_directed() {
		let refusal = serde_json::json!({
			"type": "parent_capability_verify_result",
			"id": "verify",
			"ok": false,
			"nonce": "",
			"epoch": "",
			"error": "unsupported_project_plugin_policy",
		});
		assert!(validate_directed_frame(refusal.to_string()).is_some());
		for rejected in [
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","ok":false,"nonce":"","epoch":"","error":"other"}),
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","ok":false,"nonce":"","epoch":"","error":null}),
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","ok":false,"nonce":"","epoch":"","error":7}),
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","ok":true,"nonce":"","epoch":"","error":"unsupported_project_plugin_policy"}),
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","nonce":"","epoch":"","error":"unsupported_project_plugin_policy"}),
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","ok":false,"nonce":"","epoch":"","error":"unsupported_project_plugin_policy","context":context_install_fixture()["context"].clone()}),
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","ok":false,"nonce":"","epoch":"","error":"unsupported_project_plugin_policy","context":null}),
			serde_json::json!({"type":"parent_capability_verify_result","id":"verify","ok":false,"nonce":"","epoch":"","error":"unsupported_project_plugin_policy","extra":true}),
		] {
			assert!(validate_directed_frame(rejected.to_string()).is_none(), "accepted {rejected}");
		}
	}

	#[test]
	fn parent_context_extension_and_private_egress_are_validated() {
		for required in [true, false] {
			assert!(is_v3_frame(&serde_json::json!({"type": "parent_capability_verify", "id": "verify", "contextRequired": required}).to_string()));
		}
		assert!(!is_v3_frame(
			r#"{"type":"parent_capability_verify","contextRequired":{"apiKey":"secret"}}"#
		));
		let context = context_install_fixture()["context"].clone();
		let mut result = serde_json::json!({"type": "parent_capability_verify_result", "id": "verify", "ok": true, "nonce": "nonce", "epoch": "epoch", "context": context});
		assert!(validate_directed_frame(result.to_string()).is_some());
		result["context"]["apiKey"] = "secret".into();
		assert!(validate_directed_frame(result.to_string()).is_none());
		assert!(
			validate_directed_frame(
				r#"{"type":"inherited_context_install_result","id":"child","ok":true}"#.into()
			)
			.is_some()
		);
		assert!(validate_directed_frame(r#"{"type":"inherited_context_install_result","id":"child","ok":true,"signature":"secret"}"#.into()).is_none());
		for kind in [
			"parent_capability_verify",
			"parent_capability_verify_result",
			"inherited_context_install",
			"inherited_context_install_result",
		] {
			let private = serde_json::json!({"type": kind, "id": "private"});
			let event =
				serde_json::json!({"type": "event", "generation": 1, "seq": 1, "payload": private});
			assert!(validate_directed_frame(event.to_string()).is_none());
			let replay = serde_json::json!({"type": "event_replay_result", "id": "replay", "ok": true, "generation": 1, "lastSeq": 1, "events": [event]});
			assert!(validate_directed_frame(replay.to_string()).is_none());
		}
	}

	#[tokio::test]
	async fn private_context_requires_live_frame_consumer() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		for discarded in [false, true] {
			if discarded {
				handle.discard_frame_receiver();
			}
			let mut ws = connect(&handle, "secret").await;
			let hello = next_server_hello(&mut ws).await;
			assert!(!hello.capabilities.iter().any(|cap| {
				cap == capabilities::PARENT_CAPABILITY_VERIFY_V1
					|| cap == capabilities::INHERITED_CONTEXT_INSTALL_V1
					|| cap == capabilities::INHERITED_CONTEXT_INSTALL_V2
					|| cap == capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1
					|| cap == capabilities::TURN_PROMPT_CORRELATION_V1
			}));
			for request in [
				context_install_fixture(),
				serde_json::json!({"type":"parent_capability_verify","id":"verify"}),
			] {
				ws.send(Message::Text(request.to_string().into()))
					.await
					.unwrap();
			}
			ws.send(Message::Text(r#"{"type":"ping","nonce":"barrier"}"#.into()))
				.await
				.unwrap();
			assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::Pong(_)));
		}
		handle.stop();
	}

	#[tokio::test]
	async fn prompt_correlation_requires_live_frame_consumer() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut ws).await;
		assert!(
			!hello
				.capabilities
				.iter()
				.any(|cap| cap == capabilities::TURN_PROMPT_CORRELATION_V1)
		);
		handle.stop();

		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let _frames = handle.take_frame_receiver().expect("frame receiver");
		let mut ws = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut ws).await;
		assert!(
			hello
				.capabilities
				.iter()
				.any(|cap| cap == capabilities::TURN_PROMPT_CORRELATION_V1)
		);
		handle.stop();
	}

	#[tokio::test]
	async fn private_context_frames_are_connection_local_and_not_replayed() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut frames = handle.take_frame_receiver().unwrap();
		let mut closed = handle.take_close_receiver().unwrap();
		let mut owner = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut owner).await;
		assert!(
			hello
				.capabilities
				.iter()
				.any(|cap| cap == capabilities::PARENT_CAPABILITY_VERIFY_V1)
		);
		assert!(
			!hello
				.capabilities
				.contains(&capabilities::INHERITED_CONTEXT_INSTALL_V1.into())
		);
		assert!(
			hello
				.capabilities
				.contains(&capabilities::INHERITED_CONTEXT_INSTALL_V2.into())
		);
		assert!(
			hello
				.capabilities
				.contains(&capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1.into())
		);
		let owner_id = hello.connection_id.unwrap();
		let mut observer = connect(&handle, "secret").await;
		next_server_hello(&mut observer).await;
		send_hello(&mut observer, vec!["session_host_observer_v1".into()]).await;
		for request in [
			context_install_fixture(),
			serde_json::json!({"type": "parent_capability_verify", "id": "verify", "contextRequired": true}),
		] {
			owner
				.send(Message::Text(request.to_string().into()))
				.await
				.unwrap();
			let (source, raw) = timeout(Duration::from_secs(2), frames.recv())
				.await
				.unwrap()
				.unwrap();
			assert_eq!(source, owner_id);
			assert_eq!(serde_json::from_str::<serde_json::Value>(&raw).unwrap(), request);
			let result = if request["type"] == "inherited_context_install" {
				serde_json::json!({"type": "inherited_context_install_result", "id": request["id"], "ok": true})
			} else {
				serde_json::json!({"type": "parent_capability_verify_result", "id": request["id"], "ok": true, "nonce": "nonce", "epoch": "epoch", "context": context_install_fixture()["context"]})
			};
			handle.send_to(&source, result.to_string()).unwrap();
			let Message::Text(raw) = timeout(Duration::from_secs(2), owner.next())
				.await
				.unwrap()
				.unwrap()
				.unwrap()
			else {
				panic!("expected text")
			};
			assert_eq!(serde_json::from_str::<serde_json::Value>(&raw).unwrap(), result);
		}
		let rejected = handle
			.send_to(&owner_id, context_install_fixture().to_string())
			.unwrap_err();
		let diagnostic = format!("{rejected:?}");
		assert!(!diagnostic.contains(&"a".repeat(64)));
		assert!(!diagnostic.contains(&"b".repeat(64)));
		assert!(!diagnostic.contains("/tmp/agent"));
		// A pong is an ordered barrier, not a timing-based absence assertion.
		for socket in [&mut observer, &mut owner] {
			socket
				.send(Message::Text(r#"{"type":"ping","nonce":"barrier"}"#.into()))
				.await
				.unwrap();
			assert!(matches!(next_server_msg(socket).await, ServerMessage::Pong(_)));
		}
		owner.close(None).await.unwrap();
		assert_eq!(
			timeout(Duration::from_secs(2), closed.recv())
				.await
				.unwrap()
				.unwrap(),
			owner_id
		);
		let reply = serde_json::json!({"type": "parent_capability_verify_result", "id": "verify", "ok": true, "nonce": "nonce", "epoch": "epoch", "context": context_install_fixture()["context"]});
		let rejected = handle.send_to(&owner_id, reply.to_string()).unwrap_err();
		assert_eq!(rejected.kind, DirectedDeliveryErrorKind::ConnectionUnavailable);
		assert!(!format!("{rejected:?}").contains(&"a".repeat(64)));
		observer
			.send(Message::Text(r#"{"type":"ping","nonce":"after-close"}"#.into()))
			.await
			.unwrap();
		assert!(matches!(next_server_msg(&mut observer).await, ServerMessage::Pong(_)));
		let mut late = connect(&handle, "secret").await;
		next_server_hello(&mut late).await;
		late
			.send(Message::Text(r#"{"type":"ping","nonce":"barrier"}"#.into()))
			.await
			.unwrap();
		assert!(matches!(next_server_msg(&mut late).await, ServerMessage::Pong(_)));
		handle.stop();
	}

	#[tokio::test]
	async fn inherited_project_plugin_policy_negotiates_only_with_live_frame_consumer() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut updates = handle
			.take_capability_receiver()
			.expect("capability receiver");
		let mut ws = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut ws).await;
		assert!(
			!hello
				.capabilities
				.iter()
				.any(|cap| cap == capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1)
		);
		send_hello(&mut ws, vec![capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1.into()]).await;
		let update = timeout(Duration::from_secs(2), updates.recv())
			.await
			.expect("timed out waiting for capability update")
			.expect("capability receiver closed");
		assert_eq!(update.capabilities, vec![capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1]);
		handle.stop();

		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let _frames = handle.take_frame_receiver().expect("frame receiver");
		let mut ws = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut ws).await;
		assert!(
			hello
				.capabilities
				.iter()
				.any(|cap| cap == capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1)
		);
		handle.stop();
	}

	#[tokio::test]
	async fn parent_verification_delivers_project_plugin_policy_and_rejects_malformed_values() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut frames = handle.take_frame_receiver().expect("frame receiver");
		let mut owner = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut owner).await;
		assert!(
			hello
				.capabilities
				.contains(&capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1.into())
		);
		assert!(
			hello
				.capabilities
				.contains(&capabilities::PARENT_CAPABILITY_VERIFY_V1.into())
		);
		let owner_id = hello.connection_id.unwrap();
		send_hello(&mut owner, vec![
			capabilities::PARENT_CAPABILITY_VERIFY_V1.into(),
			capabilities::INHERITED_CONTEXT_INSTALL_V2.into(),
			capabilities::INHERITED_PROJECT_PLUGIN_POLICY_V1.into(),
		])
		.await;
		let request = serde_json::json!({
			"type": "parent_capability_verify",
			"id": "verify-policy",
			"nonce": "nonce",
			"ownerSessionId": "parent-session",
			"epoch": "epoch",
			"capability": "capability",
			"cwd": "/tmp",
			"contextRequired": true,
		});
		owner
			.send(Message::Text(request.to_string()))
			.await
			.unwrap();
		let (source, raw) = timeout(Duration::from_secs(2), frames.recv())
			.await
			.unwrap()
			.unwrap();
		assert_eq!(source, owner_id);
		assert_eq!(serde_json::from_str::<serde_json::Value>(&raw).unwrap(), request);
		for version in [1, 2] {
			let mut context = context_install_fixture()["context"].clone();
			context["version"] = serde_json::json!(version);
			if version == 1 {
				context.as_object_mut().unwrap().remove("processExecution");
			}
			context["disableProjectPlugins"] = serde_json::json!(true);
			let result = serde_json::json!({
				"type": "parent_capability_verify_result",
				"id": "verify-policy",
				"ok": true,
				"nonce": "nonce",
				"epoch": "epoch",
				"context": context,
			});
			handle
				.send_to(&owner_id, result.to_string())
				.expect("policy result delivered");
			let Message::Text(raw) = timeout(Duration::from_secs(2), owner.next())
				.await
				.unwrap()
				.unwrap()
				.unwrap()
			else {
				panic!("expected text")
			};
			assert_eq!(serde_json::from_str::<serde_json::Value>(&raw).unwrap(), result);
		}
		for malformed in [
			serde_json::json!(false),
			serde_json::json!("true"),
			serde_json::json!(1),
			serde_json::json!(null),
		] {
			let mut context = context_install_fixture()["context"].clone();
			context["disableProjectPlugins"] = malformed.clone();
			let result = serde_json::json!({
				"type": "parent_capability_verify_result",
				"id": "verify-policy",
				"ok": true,
				"nonce": "nonce",
				"epoch": "epoch",
				"context": context,
			});
			let rejected = handle.send_to(&owner_id, result.to_string()).unwrap_err();
			assert_eq!(rejected.kind, DirectedDeliveryErrorKind::InvalidFrame, "{malformed}");
		}
		owner
			.send(Message::Text(r#"{"type":"ping","nonce":"barrier"}"#.into()))
			.await
			.unwrap();
		assert!(matches!(
			next_server_msg(&mut owner).await,
			ServerMessage::Pong(Pong { nonce }) if nonce == "barrier"
		));
		handle.stop();
	}

	#[tokio::test]
	async fn hello_publishes_negotiated_capabilities() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut updates = handle
			.take_capability_receiver()
			.expect("capability receiver");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		send_hello(&mut ws, vec![capabilities::TOOL_ACTIVITY_V1.into()]).await;

		let update = tokio::time::timeout(Duration::from_secs(2), updates.recv())
			.await
			.expect("timed out waiting for capability update")
			.expect("capability receiver closed");
		assert_eq!(update.capabilities, vec![capabilities::TOOL_ACTIVITY_V1]);
		assert!(!update.connection_id.is_empty());
		handle.stop();
	}

	#[tokio::test]
	async fn event_replay_forwards_authoritative_capabilities() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut frames = handle.take_frame_receiver().expect("frame receiver");
		let mut updates = handle
			.take_capability_receiver()
			.expect("capability receiver");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		send_hello(&mut ws, vec![capabilities::TOOL_ACTIVITY_V1.into()]).await;
		updates.recv().await.expect("capability update");
		ws.send(Message::Text(r#"{"type":"event_replay","id":"replay-1"}"#.into()))
			.await
			.unwrap();

		let (_, frame) = tokio::time::timeout(Duration::from_secs(2), frames.recv())
			.await
			.expect("timed out waiting for replay frame")
			.expect("frame receiver closed");
		let frame: serde_json::Value = serde_json::from_str(&frame).unwrap();
		assert_eq!(frame["capabilities"], serde_json::json!([capabilities::TOOL_ACTIVITY_V1]));
		handle.stop();
	}
	#[tokio::test]
	async fn event_replay_negotiates_observation_without_client_hello() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut frames = handle.take_frame_receiver().expect("frame receiver");
		let mut updates = handle
			.take_capability_receiver()
			.expect("capability receiver");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		ws.send(Message::Text(
			r#"{"type":"event_replay","id":"observe","capabilities":["turn_stream","session_host_observer_v1"]}"#.into(),
		)).await.unwrap();
		let update = tokio::time::timeout(Duration::from_secs(2), updates.recv())
			.await
			.unwrap()
			.unwrap();
		assert_eq!(update.capabilities, vec![
			capabilities::TURN_STREAM,
			capabilities::SESSION_HOST_OBSERVER_V1
		]);
		let (connection_id, frame) = tokio::time::timeout(Duration::from_secs(2), frames.recv())
			.await
			.unwrap()
			.unwrap();
		assert_eq!(connection_id, update.connection_id);
		let frame: serde_json::Value = serde_json::from_str(&frame).unwrap();
		assert_eq!(frame["capabilities"], serde_json::json!(update.capabilities));
		handle.stop();
	}

	#[tokio::test]
	async fn event_replay_merges_capabilities_after_repeated_hello() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut frames = handle.take_frame_receiver().expect("frame receiver");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		send_hello(&mut ws, vec![]).await;
		send_hello(&mut ws, vec![capabilities::TOOL_ACTIVITY_V1.into()]).await;
		ws.send(Message::Text(
			r#"{"type":"event_replay","id":"replay-observer","capabilities":["session_host_observer_v1"]}"#.into(),
		))
		.await
		.unwrap();

		let (_, frame) = tokio::time::timeout(Duration::from_secs(2), frames.recv())
			.await
			.expect("timed out waiting for replay frame")
			.expect("frame receiver closed");
		let frame: serde_json::Value = serde_json::from_str(&frame).unwrap();
		assert_eq!(
			frame["capabilities"],
			serde_json::json!([
				capabilities::TOOL_ACTIVITY_V1,
				capabilities::SESSION_HOST_OBSERVER_V1
			])
		);
		handle.stop();
	}

	#[tokio::test]
	async fn tool_activity_is_sent_only_to_capable_clients() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut updates = handle
			.take_capability_receiver()
			.expect("capability receiver");
		let mut non_capable = connect(&handle, "secret").await;
		next_server_hello(&mut non_capable).await;
		send_hello(&mut non_capable, vec![]).await;
		let mut capable = connect(&handle, "secret").await;
		next_server_hello(&mut capable).await;
		send_hello(&mut capable, vec![capabilities::TOOL_ACTIVITY_V1.into()]).await;
		wait_for_clients(&handle, 2).await;
		for _ in 0..2 {
			tokio::time::timeout(Duration::from_secs(2), updates.recv())
				.await
				.expect("timed out waiting for capability update")
				.expect("capability receiver closed");
		}

		handle
			.push_frame(ServerMessage::ToolActivity(ToolActivity {
				session_id:     "s".into(),
				tool_call_id:   "call-1".into(),
				tool_name:      "functions.read".into(),
				phase:          ToolActivityPhase::Started,
				args_summary:   None,
				result_summary: None,
				is_error:       None,
			}))
			.unwrap();

		assert!(matches!(
			next_server_msg(&mut capable).await,
			ServerMessage::ToolActivity(activity) if activity.tool_call_id == "call-1"
		));
		assert!(
			tokio::time::timeout(Duration::from_millis(100), non_capable.next())
				.await
				.is_err()
		);
		handle.stop();
	}

	#[tokio::test]
	async fn awaiting_input_is_delivered_only_to_advertising_clients() {
		use crate::protocol::{AwaitingInput, AwaitingInputKind};

		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut updates = handle
			.take_capability_receiver()
			.expect("capability receiver");
		let mut capable = connect(&handle, "secret").await;
		let capable_id = next_server_hello(&mut capable).await.connection_id.unwrap();
		send_hello(&mut capable, vec![capabilities::AWAITING_INPUT_V1.into()]).await;
		let mut legacy = connect(&handle, "secret").await;
		next_server_hello(&mut legacy).await;
		send_hello(&mut legacy, vec![]).await;
		let mut tool_only = connect(&handle, "secret").await;
		next_server_hello(&mut tool_only).await;
		send_hello(&mut tool_only, vec![capabilities::TOOL_ACTIVITY_V2.into()]).await;
		for _ in 0..3 {
			timeout(Duration::from_secs(2), updates.recv())
				.await
				.unwrap()
				.unwrap();
		}

		let frame = ServerMessage::AwaitingInput(AwaitingInput {
			session_id:   "s".into(),
			tool_call_id: "c".into(),
			tool_name:    "bash".into(),
			kind:         AwaitingInputKind::DeviceCode,
		});
		handle.push_frame(frame.clone()).unwrap();
		assert_eq!(next_server_msg(&mut capable).await, frame);
		assert!(
			timeout(Duration::from_millis(100), legacy.next())
				.await
				.is_err()
		);
		assert!(
			timeout(Duration::from_millis(100), tool_only.next())
				.await
				.is_err()
		);

		// The excluded-recipient raw fan-out must enforce the same capability.
		assert!(
			!handle
				.push_frame_excluding(frame.clone(), &[capable_id])
				.unwrap()
		);
		assert!(
			timeout(Duration::from_millis(100), legacy.next())
				.await
				.is_err()
		);
		assert!(
			timeout(Duration::from_millis(100), tool_only.next())
				.await
				.is_err()
		);
		assert!(
			handle
				.push_frame_excluding(frame.clone(), &["nonexistent".into()])
				.unwrap()
		);
		assert_eq!(next_server_msg(&mut capable).await, frame);
		assert!(
			handle
				.push_frame_and_wait(frame.clone(), Duration::from_secs(2))
				.await
				.unwrap()
		);
		assert_eq!(next_server_msg(&mut capable).await, frame);
		assert!(
			timeout(Duration::from_millis(100), legacy.next())
				.await
				.is_err()
		);
		assert!(
			timeout(Duration::from_millis(100), tool_only.next())
				.await
				.is_err()
		);
		handle.stop();
	}

	#[tokio::test]
	async fn start_binds_ephemeral_port() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		assert_ne!(handle.addr().port(), 0);
		assert!(handle.addr().ip().is_loopback());
		handle.stop();
	}

	#[tokio::test]
	async fn start_binds_ipv6_loopback_when_available() {
		let mut config = ServerConfig::new("ipv6", "secret");
		config.host = IpAddr::V6(Ipv6Addr::LOCALHOST);
		let handle = match start(config).await {
			Ok(handle) => handle,
			Err(error) if error.kind() == std::io::ErrorKind::AddrNotAvailable => return,
			Err(error) => panic!("IPv6 loopback bind failed: {error}"),
		};
		assert!(handle.addr().ip().is_loopback());
		assert!(handle.addr().ip().is_ipv6());
		let mut ws = connect(&handle, "secret").await;
		assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::Hello(_)));
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn start_rejects_empty_token_before_endpoint_publication() {
		let root = std::env::temp_dir().join(format!(
			"gjc-empty-token-{}-{}",
			std::process::id(),
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap()
				.as_nanos()
		));
		std::fs::create_dir_all(&root).unwrap();
		let mut config = ServerConfig::new("empty-token", "");
		config.state_root = Some(root.clone());
		let occupied = TcpListener::bind(SocketAddr::new(config.host, 0))
			.await
			.unwrap();
		config.port = occupied.local_addr().unwrap().port();

		let error = match start(config).await {
			Ok(handle) => {
				handle.stop_and_wait().await;
				panic!("empty token unexpectedly started a server");
			},
			Err(error) => error,
		};
		assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
		assert_eq!(error.to_string(), "notification server token must not be empty");
		assert!(
			!crate::discovery::endpoint_path(&root, "empty-token").exists(),
			"rejected startup must not publish endpoint discovery"
		);
		drop(occupied);
		std::fs::remove_dir_all(&root).ok();
	}

	#[tokio::test]
	async fn nonempty_opaque_and_whitespace_tokens_remain_valid_startup_inputs() {
		let opaque = "opaque._~-token";
		let opaque_handle = start(ServerConfig::new("opaque", opaque)).await.unwrap();
		let mut ws = connect(&opaque_handle, opaque).await;
		assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::Hello(_)));
		ws.close(None).await.unwrap();
		opaque_handle.stop_and_wait().await;

		let whitespace = " \t ";
		// The query parser intentionally does not percent-decode because production
		// tokens are URL-safe. Exercise its no-trim contract directly so startup
		// continues to preserve every nonempty opaque value.
		assert!(
			token_from_query(Some("token= \t "))
				.is_some_and(|candidate| tokens_match(candidate.as_str(), whitespace))
		);
		let whitespace_handle = start(ServerConfig::new("whitespace", whitespace))
			.await
			.unwrap();
		assert_ne!(whitespace_handle.addr().port(), 0);
		whitespace_handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn nonempty_token_rejects_missing_empty_and_wrong_query_credentials() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		for path in ["/", "/?token=", "/?token=wrong"] {
			let url = format!("ws://{}{}", handle.addr(), path);
			assert!(connect_async(url).await.is_err(), "credential {path:?} was accepted");
		}
		let mut ws = connect(&handle, "secret").await;
		assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::Hello(_)));
		ws.close(None).await.unwrap();
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn wrong_token_is_rejected() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let url = format!("ws://{}/?token=wrong", handle.addr());
		assert!(connect_async(url).await.is_err());
		handle.stop();
	}

	#[tokio::test]
	async fn workflow_gate_correlation_survives_same_server_replay() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		handle
			.register_workflow_gate_ask(ask("presentation-1"), "gate-1".into(), true)
			.unwrap();

		let mut first = connect(&handle, "secret").await;
		let _ = next_server_hello(&mut first).await;
		let first_raw = first
			.next()
			.await
			.expect("workflow frame")
			.expect("websocket frame");
		let Message::Text(first_raw) = first_raw else {
			panic!("expected workflow text frame")
		};
		let first_workflow = crate::protocol::decode_workflow_gate_action_needed(first_raw.as_str())
			.unwrap()
			.expect("workflow correlation");
		assert_eq!(first_workflow.action.id, "presentation-1");
		assert_eq!(first_workflow.workflow_gate_id, "gate-1");

		let mut replay = connect(&handle, "secret").await;
		let _ = next_server_hello(&mut replay).await;
		let replay_raw = replay
			.next()
			.await
			.expect("replayed workflow frame")
			.expect("websocket frame");
		let Message::Text(replay_raw) = replay_raw else {
			panic!("expected replay text frame")
		};
		let replay_workflow =
			crate::protocol::decode_workflow_gate_action_needed(replay_raw.as_str())
				.unwrap()
				.expect("replayed workflow correlation");
		assert_eq!(replay_workflow, first_workflow);
		handle.stop();
	}

	#[tokio::test]
	async fn empty_workflow_gate_correlation_is_rejected_without_registry_mutation() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		handle.register_ask(ask("existing"), true);
		let identity = handle.current_identity();

		assert_eq!(
			handle.register_workflow_gate_ask(ask("replacement"), String::new(), true),
			Err(WorkflowGateRegistrationError::EmptyWorkflowGateId)
		);
		assert_eq!(handle.current_identity(), identity);
		assert!(handle.current_workflow_gate_ask().is_none());
		handle.stop();
	}

	#[tokio::test]
	async fn ask_broadcast_then_reply_resolves() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		// wait for the client to be subscribed before broadcasting
		wait_for_clients(&handle, 1).await;

		handle.register_ask(ask("a1"), true);
		let got = next_server_msg(&mut ws).await;
		assert!(
			matches!(got, ServerMessage::ActionNeeded(a) if a.id == "a1" && a.kind == ActionKind::Ask)
		);

		let reply = Reply {
			id:              "a1".into(),
			answer:          ReplyAnswer::Index(0),
			token:           "secret".into(),
			idempotency_key: None,
		};
		ws.send(Message::Text(serde_json::to_string(&ClientMessage::Reply(reply)).unwrap()))
			.await
			.unwrap();

		let resolved = next_server_msg(&mut ws).await;
		match resolved {
			ServerMessage::ActionResolved(r) => {
				assert_eq!(r.id, "a1");
				assert_eq!(r.resolved_by, crate::protocol::ResolvedBy::Client);
			},
			other => panic!("expected action_resolved, got {other:?}"),
		}
		handle.stop();
	}

	#[tokio::test]
	async fn mixed_clients_receive_capability_tailored_controlled_presentations() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut v2 = connect(&handle, "secret").await;
		next_server_hello(&mut v2).await;
		let mut v3 = connect(&handle, "secret").await;
		next_server_hello(&mut v3).await;
		send_hello(&mut v2, vec![]).await;
		send_hello(&mut v3, vec![capabilities::ASK_CONTROLS_V1.into()]).await;
		wait_for_clients(&handle, 2).await;

		handle.register_ask(controlled_ask("a1"), true);
		assert!(matches!(
			next_server_msg(&mut v2).await,
			ServerMessage::ActionUnavailable(ActionUnavailable { id, reason: ActionUnavailableReason::MissingCapability, .. }) if id == "a1"
		));
		assert!(matches!(
			next_server_msg(&mut v3).await,
			ServerMessage::ActionNeeded(needed) if needed.id == "a1" && !needed.controls.is_empty()
		));
		handle.stop();
	}

	#[test]
	fn controlled_ask_defers_before_hello_then_times_out_unavailable() {
		run_paused_test(async {
			let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
			let mut ws = connect(&handle, "secret").await;
			next_server_hello(&mut ws).await;
			tokio::task::yield_now().await;
			handle.register_ask(controlled_ask("a1"), true);
			tokio::task::yield_now().await;
			assert!(
				handle
					.state
					.connections
					.lock()
					.values()
					.all(|connection| connection.delivered.is_none())
			);

			tokio::time::advance(CLIENT_HELLO_GRACE).await;
			wait_for_controlled_delivery(&handle).await;
			assert!(matches!(
				next_server_msg_after_delivery(&mut ws).await,
				ServerMessage::ActionUnavailable(ActionUnavailable { id, .. }) if id == "a1"
			));
			handle.stop();
		});
	}

	#[test]
	fn hello_timeout_persists_when_idle_for_later_controlled_ask() {
		run_paused_test(async {
			let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
			let mut ws = connect(&handle, "secret").await;
			next_server_hello(&mut ws).await;
			tokio::task::yield_now().await;
			tokio::time::advance(CLIENT_HELLO_GRACE).await;
			tokio::task::yield_now().await;

			handle.register_ask(controlled_ask("a1"), true);
			wait_for_controlled_delivery(&handle).await;
			assert!(matches!(
				next_server_msg_after_delivery(&mut ws).await,
				ServerMessage::ActionUnavailable(ActionUnavailable { id, .. }) if id == "a1"
			));
			handle.stop();
		});
	}

	#[tokio::test]
	async fn unavailable_controlled_ask_upgrades_once_after_capable_hello() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		send_hello(&mut ws, vec![]).await;
		handle.register_ask(controlled_ask("a1"), true);
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ActionUnavailable(ActionUnavailable { id, .. }) if id == "a1"
		));

		send_hello(&mut ws, vec![capabilities::ASK_CONTROLS_V1.into()]).await;
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ActionNeeded(needed) if needed.id == "a1" && !needed.controls.is_empty()
		));
		handle.stop();
	}

	#[tokio::test]
	async fn repeated_reduced_hello_never_downgrades_full_controlled_delivery() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		send_hello(&mut ws, vec![capabilities::ASK_CONTROLS_V1.into()]).await;
		handle.register_ask(controlled_ask("a1"), true);
		let _ = next_server_msg(&mut ws).await;

		send_hello(&mut ws, vec![]).await;
		tokio::task::yield_now().await;
		let connection = handle.state.connections.lock().values().next().cloned();
		assert!(matches!(
			connection,
			Some(Connection {
				negotiation: Negotiation::Negotiated,
				delivered: Some(Delivered { presentation: Presentation::Full, .. }),
				capabilities,
				..
			}) if capabilities.contains(&capabilities::ASK_CONTROLS_V1.into())
		));
		handle.stop();
	}

	#[tokio::test]
	async fn non_capable_controlled_reply_is_rejected_without_claim() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		let handle = start(config).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		send_hello(&mut ws, vec![]).await;
		handle.register_ask(controlled_ask("a1"), true);
		let _ = next_server_msg(&mut ws).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::Reply(Reply {
				id:              "a1".into(),
				answer:          ReplyAnswer::Index(0),
				token:           "secret".into(),
				idempotency_key: None,
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ReplyRejected(ReplyRejected { id, reason: RejectReason::InvalidAnswer }) if id == "a1"
		));
		assert!(!handle.state.registry.lock().has_claim_for_action("a1"));
		handle.stop();
	}

	#[tokio::test]
	async fn pending_same_id_registration_is_rejected_without_replacing_delivery_identity() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		handle.register_ask(controlled_ask("a1"), true);
		let original = handle.current_identity().expect("original identity");

		assert_eq!(
			handle.try_register_ask(controlled_ask("a1"), true),
			Err(ActionRegistrationError::ActionIdAlreadyRegistered)
		);
		assert_eq!(handle.current_identity(), Some(original));
		handle.stop();
	}

	#[tokio::test]
	async fn deferred_stale_reevaluation_never_writes_resolved_or_replaced_ask() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		handle.register_ask(controlled_ask("old"), true);
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		tokio::task::yield_now().await;
		handle.resolve_local("old", None);
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ActionResolved(resolved) if resolved.id == "old"
		));
		handle.register_ask(controlled_ask("new"), true);
		send_hello(&mut ws, vec![capabilities::ASK_CONTROLS_V1.into()]).await;
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ActionNeeded(needed) if needed.id == "new"
		));
		handle.stop();
	}

	#[tokio::test]
	async fn reconnect_resets_controlled_delivery_authority_for_the_new_generation() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut first = connect(&handle, "secret").await;
		next_server_hello(&mut first).await;
		send_hello(&mut first, vec![capabilities::ASK_CONTROLS_V1.into()]).await;
		handle.register_ask(controlled_ask("a1"), true);
		assert!(matches!(next_server_msg(&mut first).await, ServerMessage::ActionNeeded(_)));
		first.close(None).await.unwrap();
		tokio::time::timeout(Duration::from_secs(1), async {
			loop {
				if handle.state.connections.lock().is_empty() {
					break;
				}
				tokio::task::yield_now().await;
			}
		})
		.await
		.expect("first generation removed");

		let mut second = connect(&handle, "secret").await;
		next_server_hello(&mut second).await;
		let new_connection = handle.state.connections.lock().values().next().cloned();
		assert!(matches!(
			new_connection,
			Some(Connection {
				negotiation: Negotiation::AwaitingHello,
				delivered: None,
				capabilities,
				..
			}) if capabilities.is_empty()
		));

		second
			.send(Message::Text(
				serde_json::to_string(&ClientMessage::Reply(Reply {
					id:              "a1".into(),
					answer:          ReplyAnswer::Index(0),
					token:           "secret".into(),
					idempotency_key: None,
				}))
				.unwrap(),
			))
			.await
			.unwrap();
		assert!(matches!(
			next_server_msg(&mut second).await,
			ServerMessage::ReplyRejected(ReplyRejected { reason: RejectReason::InvalidAnswer, .. })
		));

		send_hello(&mut second, vec![]).await;
		assert!(matches!(
			next_server_msg(&mut second).await,
			ServerMessage::ActionUnavailable(ActionUnavailable { id, .. }) if id == "a1"
		));
		handle.stop();
	}

	#[tokio::test]
	async fn push_frame_broadcasts_threaded_frames_and_preserves_ask() {
		use crate::protocol::{EphemeralTurnResult, IdentityHeader, TurnPhase, TurnStream};
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;

		handle
			.push_frame(ServerMessage::IdentityHeader(IdentityHeader {
				session_id: "s".into(),
				repo:       "gajae-code".into(),
				branch:     "feat/notification-surface".into(),
				machine:    "m1".into(),
				title:      Some("Session".into()),
			}))
			.unwrap();
		match next_server_msg(&mut ws).await {
			ServerMessage::IdentityHeader(h) => assert_eq!(h.repo, "gajae-code"),
			other => panic!("expected identity_header, got {other:?}"),
		}

		handle
			.push_frame(ServerMessage::TurnStream(TurnStream {
				session_id:   "s".into(),
				phase:        TurnPhase::Finalized,
				text:         "done".into(),
				final_answer: None,
				message_ref:  None,
			}))
			.unwrap();
		match next_server_msg(&mut ws).await {
			ServerMessage::TurnStream(t) => {
				assert_eq!(t.phase, TurnPhase::Finalized);
				assert_eq!(t.text, "done");
			},
			other => panic!("expected turn_stream, got {other:?}"),
		}
		handle
			.push_frame(ServerMessage::EphemeralTurnResult(EphemeralTurnResult {
				session_id: "s".into(),
				request_id: "btw:123e4567-e89b-42d3-a456-426614174000".into(),
				update_id:  7,
				message_id: 8,
				thread_id:  "42".into(),
				status:     crate::protocol::EphemeralTurnStatus::Ok,
				text:       Some("side answer".into()),
			}))
			.unwrap();
		match next_server_msg(&mut ws).await {
			ServerMessage::EphemeralTurnResult(result) => {
				assert_eq!(result.request_id, "btw:123e4567-e89b-42d3-a456-426614174000");
				assert_eq!(result.update_id, 7);
				assert_eq!(result.message_id, 8);
			},
			other => panic!("expected ephemeral_turn_result, got {other:?}"),
		}

		// Asks share the connection-local reevaluation path alongside streaming frames.
		handle.register_ask(ask("a1"), true);
		match next_server_msg(&mut ws).await {
			ServerMessage::ActionNeeded(a) => assert_eq!(a.id, "a1"),
			other => panic!("expected action_needed, got {other:?}"),
		}
		handle.stop();
	}

	#[tokio::test]
	async fn push_frame_and_wait_acknowledges_socket_delivery() {
		use crate::protocol::IdentityHeader;
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let frame = ServerMessage::IdentityHeader(IdentityHeader {
			session_id: "s".into(),
			repo:       "gajae-code".into(),
			branch:     "test".into(),
			machine:    "m1".into(),
			title:      None,
		});
		assert!(
			!handle
				.push_frame_and_wait(frame.clone(), Duration::from_millis(100))
				.await
				.unwrap()
		);

		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;
		assert!(
			handle
				.push_frame_and_wait(frame, Duration::from_secs(1))
				.await
				.unwrap()
		);
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::IdentityHeader(IdentityHeader { session_id, .. }) if session_id == "s"
		));
		handle.stop();
	}

	#[tokio::test]
	async fn push_frame_excluding_preserves_raw_delivery_only_for_legacy_recipients() {
		use crate::protocol::IdentityHeader;
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut positioned = connect(&handle, "secret").await;
		let positioned_id = next_server_hello(&mut positioned)
			.await
			.connection_id
			.expect("positioned connection id");
		let mut legacy = connect(&handle, "secret").await;
		next_server_hello(&mut legacy).await;
		wait_for_clients(&handle, 2).await;

		let frame = ServerMessage::IdentityHeader(IdentityHeader {
			session_id: "s".into(),
			repo:       "gajae-code".into(),
			branch:     "test".into(),
			machine:    "m1".into(),
			title:      None,
		});
		assert!(
			handle
				.push_frame_excluding(frame, &[positioned_id])
				.expect("legacy-only delivery")
		);

		assert!(matches!(
			tokio::time::timeout(Duration::from_secs(2), legacy.next()).await,
			Ok(Some(Ok(Message::Text(text)))) if text.contains("identity_header")
		));
		assert!(
			tokio::time::timeout(Duration::from_millis(300), positioned.next())
				.await
				.is_err()
		);
		handle.stop();
	}

	#[tokio::test]
	async fn push_frame_excluding_reports_when_no_connection_accepts_the_frame() {
		use crate::protocol::IdentityHeader;
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let frame = ServerMessage::IdentityHeader(IdentityHeader {
			session_id: "s".into(),
			repo:       "gajae-code".into(),
			branch:     "test".into(),
			machine:    "m1".into(),
			title:      None,
		});

		assert!(!handle.push_frame_excluding(frame, &[]).unwrap());
		handle.stop();
	}
	#[tokio::test]
	async fn push_frame_rejects_asks_and_egress_filter_allows_only_idle_broadcasts() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;

		assert_eq!(
			handle.push_frame(ServerMessage::ActionNeeded(controlled_ask("blocked"))),
			Err(PushFrameError::ActionNeededProhibited),
		);
		let _ = handle
			.state
			.tx
			.send(Arc::new(ServerMessage::ActionNeeded(controlled_ask("injected"))));
		assert!(
			tokio::time::timeout(Duration::from_millis(50), ws.next())
				.await
				.is_err()
		);

		handle.note_idle(idle("idle-1"));
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ActionNeeded(needed)
				if needed.kind == ActionKind::Idle && needed.id == "idle-1" && needed.controls.is_empty()
		));
		handle.stop();
	}

	#[tokio::test]
	async fn unknown_action_reply_is_rejected_to_sender() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;

		let reply = Reply {
			id:              "ghost".into(),
			answer:          ReplyAnswer::Index(0),
			token:           "secret".into(),
			idempotency_key: None,
		};
		ws.send(Message::Text(serde_json::to_string(&ClientMessage::Reply(reply)).unwrap()))
			.await
			.unwrap();

		let rejected = next_server_msg(&mut ws).await;
		match rejected {
			ServerMessage::ReplyRejected(r) => {
				assert_eq!(r.id, "ghost");
				assert_eq!(r.reason, crate::protocol::RejectReason::UnknownAction);
			},
			other => panic!("expected reply_rejected, got {other:?}"),
		}
		handle.stop();
	}

	#[tokio::test]
	async fn late_client_gets_buffered_ask_replay() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		// register before any client connects
		handle.register_ask(ask("a1"), true);
		// connect afterwards: should receive the buffered ask on connect
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		let got = next_server_msg(&mut ws).await;
		assert!(matches!(got, ServerMessage::ActionNeeded(a) if a.id == "a1"));
		handle.stop();
	}

	#[tokio::test]
	async fn hello_before_replay() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		handle.register_ask(ask("a1"), true);

		let mut ws = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut ws).await;
		assert_eq!(hello.capabilities, vec![
			capabilities::THREADED,
			capabilities::CONTEXT,
			capabilities::TURN_STREAM,
			capabilities::TURN_STREAM_COMPACT_V1,
			capabilities::SESSION_HOST_OBSERVER_V1,
			capabilities::IMAGES,
			capabilities::CONFIG,
			capabilities::CLIENT_PING_PONG,
			capabilities::SESSION_READY,
			capabilities::ASK_CONTROLS_V1,
			capabilities::ASK_SELECTED_ACK_V1,
			capabilities::TOOL_ACTIVITY_V1,
			capabilities::AWAITING_INPUT_V1,
			capabilities::EPHEMERAL_TURN_V1,
		]);

		match next_server_msg(&mut ws).await {
			ServerMessage::ActionNeeded(a) => assert_eq!(a.id, "a1"),
			other => panic!("expected replayed action_needed, got {other:?}"),
		}
		handle.stop();
	}

	#[tokio::test]
	async fn exact_request_frame_ceiling_is_accepted_and_one_byte_over_closes_only_its_socket() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut bounded = connect(&handle, "secret").await;
		next_server_hello(&mut bounded).await;
		let mut healthy = connect(&handle, "secret").await;
		next_server_hello(&mut healthy).await;
		wait_for_clients(&handle, 2).await;

		let envelope_bytes =
			serde_json::to_string(&ClientMessage::Ping(Ping { nonce: String::new() }))
				.unwrap()
				.len();
		let nonce = "x".repeat(REQUEST_FRAME_BYTES - envelope_bytes);
		let exact =
			serde_json::to_string(&ClientMessage::Ping(Ping { nonce: nonce.clone() })).unwrap();
		assert_eq!(exact.len(), 256 * 1024);
		bounded
			.send(Message::Text(exact))
			.await
			.expect("send exact private request ceiling");
		match timeout(Duration::from_secs(2), next_server_msg(&mut bounded))
			.await
			.expect("exact private request must receive its real pong")
		{
			ServerMessage::Pong(pong) => assert_eq!(pong.nonce, nonce),
			other => panic!("expected exact-frame pong, got {other:?}"),
		}

		let over =
			serde_json::to_string(&ClientMessage::Ping(Ping { nonce: format!("{nonce}x") })).unwrap();
		assert_eq!(over.len(), 256 * 1024 + 1);
		bounded
			.send(Message::Text(over))
			.await
			.expect("send one-byte-over private request");
		match timeout(Duration::from_secs(2), bounded.next())
			.await
			.expect("one-byte-over private request must close its socket")
		{
			Some(Ok(Message::Close(Some(frame)))) => assert_eq!(frame.code, CloseCode::Size),
			Some(Err(_)) | None => {},
			Some(Ok(message)) => panic!("one-byte-over private request was not rejected: {message:?}"),
		}
		wait_for_clients(&handle, 1).await;
		healthy
			.send(Message::Text(
				serde_json::to_string(&ClientMessage::Ping(Ping { nonce: "healthy".into() })).unwrap(),
			))
			.await
			.expect("unrelated authenticated socket remains writable");
		assert!(
			matches!(next_server_msg(&mut healthy).await, ServerMessage::Pong(Pong { nonce }) if nonce == "healthy")
		);
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn ping_gets_pong() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut sender = connect(&handle, "secret").await;
		next_server_hello(&mut sender).await;
		let mut other = connect(&handle, "secret").await;
		next_server_hello(&mut other).await;
		wait_for_clients(&handle, 2).await;

		sender
			.send(Message::Text(
				serde_json::to_string(&ClientMessage::Ping(Ping { nonce: "n1".into() })).unwrap(),
			))
			.await
			.unwrap();

		match next_server_msg(&mut sender).await {
			ServerMessage::Pong(p) => assert_eq!(p.nonce, "n1"),
			other => panic!("expected pong, got {other:?}"),
		}
		let broadcast =
			tokio::time::timeout(std::time::Duration::from_millis(300), next_server_msg(&mut other))
				.await;
		assert!(broadcast.is_err(), "pong must not be broadcast");
		handle.stop();
	}

	#[tokio::test]
	async fn resolve_local_broadcasts_resolved() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;
		handle.register_ask(ask("a1"), true);
		let _needed = next_server_msg(&mut ws).await;

		handle.resolve_local("a1", None);
		let resolved = next_server_msg(&mut ws).await;
		match resolved {
			ServerMessage::ActionResolved(r) => {
				assert_eq!(r.id, "a1");
				assert_eq!(r.resolved_by, crate::protocol::ResolvedBy::Local);
			},
			other => panic!("expected action_resolved local, got {other:?}"),
		}
		handle.stop();
	}

	#[tokio::test]
	async fn stop_is_idempotent() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		handle.stop();
		handle.stop();
		handle.stop();
	}

	#[tokio::test]
	async fn awaited_stop_joins_half_open_and_established_connections_idempotently() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let half_open = TcpStream::connect(handle.addr()).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;

		let left = handle.clone();
		let right = handle.clone();
		tokio::time::timeout(Duration::from_secs(1), async move {
			tokio::join!(left.stop_and_wait(), right.stop_and_wait());
		})
		.await
		.expect("awaited stop joins every accepted connection");

		drop(half_open);
		assert_eq!(handle.client_count(), 0);
		handle.stop_and_wait().await;
	}

	#[tokio::test]
	async fn forward_mode_routes_reply_to_host_then_resolves() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		let handle = start(config).await.unwrap();
		let mut rx = handle.take_reply_receiver().expect("forward receiver");
		assert!(handle.take_reply_receiver().is_none(), "receiver is take-once");

		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;
		handle.register_ask(ask("a1"), true);
		let _needed = next_server_msg(&mut ws).await;

		let reply = Reply {
			id:              "a1".into(),
			answer:          ReplyAnswer::Index(1),
			token:           "secret".into(),
			idempotency_key: None,
		};
		ws.send(Message::Text(serde_json::to_string(&ClientMessage::Reply(reply)).unwrap()))
			.await
			.unwrap();

		let fwd = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
			.await
			.expect("forward timeout")
			.expect("reply forwarded");
		assert_eq!(fwd.reply.id, "a1");

		assert_eq!(fwd.reply.answer, ReplyAnswer::Index(1));

		assert!(!handle.resolve_client("a1", Some(ReplyAnswer::Index(1)), None));
		assert!(!handle.resolve_claim("stale-receipt", Some(ReplyAnswer::Index(1)), None));
		assert!(!handle.close_claim_invalid("stale-receipt"));
		assert!(!handle.cancel_claim("stale-receipt"));
		assert!(handle.resolve_claim(&fwd.reply_receipt_id, Some(ReplyAnswer::Index(1)), None));
		let resolved = next_server_msg(&mut ws).await;
		assert!(
			matches!(resolved, ServerMessage::ActionResolved(r) if r.id == "a1" && r.resolved_by == crate::protocol::ResolvedBy::Client)
		);
		handle.stop();
	}

	#[tokio::test]
	async fn live_selected_ack_is_origin_bound_and_correlated() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		let handle = start(config).await.unwrap();
		let mut replies = handle.take_reply_receiver().expect("forward receiver");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::Hello(ClientHello {
				protocol_version: PROTOCOL_VERSION,
				capabilities:     vec![capabilities::ASK_SELECTED_ACK_V1.into()],
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		wait_for_clients(&handle, 1).await;
		handle.register_ask(ask("a1"), true);
		let _ = next_server_msg(&mut ws).await;
		let reply = Reply {
			id:              "a1".into(),
			answer:          ReplyAnswer::Index(0),
			token:           "secret".into(),
			idempotency_key: Some("k1".into()),
		};
		ws.send(Message::Text(serde_json::to_string(&ClientMessage::Reply(reply)).unwrap()))
			.await
			.unwrap();
		let claim = replies.recv().await.expect("claimed reply");
		let request = AskSelectedAckRequest::Live {
			request_id:  "r1".into(),
			commit_key:  "c1".into(),
			action_id:   "a1".into(),
			deadline_at: (std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap()
				.as_millis()
				+ 5_000) as i64,
		};
		let request_task = {
			let handle = handle.clone();
			let receipt = claim.reply_receipt_id.clone();
			tokio::spawn(async move { handle.request_ask_selected_ack(&receipt, request).await })
		};
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::AskSelectedAckRequest(AskSelectedAckRequest::Live { request_id, commit_key, .. })
				if request_id == "r1" && commit_key == "c1"
		));
		let mut wrong_origin = connect(&handle, "secret").await;
		next_server_hello(&mut wrong_origin).await;
		let _ = next_server_msg(&mut wrong_origin).await;
		wrong_origin
			.send(Message::Text(
				serde_json::to_string(&ClientMessage::AskSelectedAckResult(
					crate::protocol::AskSelectedAckResult {
						request_id: "r1".into(),
						commit_key: "c1".into(),
						outcome:    AskSelectedAckOutcome::Delivered { message_id: 99 },
					},
				))
				.unwrap(),
			))
			.await
			.unwrap();
		tokio::time::sleep(Duration::from_millis(20)).await;
		assert!(!request_task.is_finished(), "wrong-origin result settled request");
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::AskSelectedAckResult(
				crate::protocol::AskSelectedAckResult {
					request_id: "r1".into(),
					commit_key: "c1".into(),
					outcome:    AskSelectedAckOutcome::Delivered { message_id: 42 },
				},
			))
			.unwrap(),
		))
		.await
		.unwrap();
		assert_eq!(request_task.await.unwrap(), AskSelectedAckOutcome::Delivered { message_id: 42 });
		handle.resolve_claim(&claim.reply_receipt_id, Some(ReplyAnswer::Index(0)), Some("k1".into()));
		assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::ActionResolved(_)));
		handle.stop();
	}

	#[tokio::test]
	async fn dispatched_acknowledgement_disconnect_is_unknown() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		let handle = start(config).await.unwrap();
		let mut replies = handle.take_reply_receiver().expect("forward receiver");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::Hello(ClientHello {
				protocol_version: PROTOCOL_VERSION,
				capabilities:     vec![capabilities::ASK_SELECTED_ACK_V1.into()],
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		handle.register_ask(ask("a1"), true);
		let _ = next_server_msg(&mut ws).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::Reply(Reply {
				id:              "a1".into(),
				answer:          ReplyAnswer::Index(0),
				token:           "secret".into(),
				idempotency_key: Some("k1".into()),
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		let claim = replies.recv().await.expect("claimed reply");
		let task = {
			let handle = handle.clone();
			let receipt = claim.reply_receipt_id.clone();
			tokio::spawn(async move {
				handle
					.request_ask_selected_ack(&receipt, AskSelectedAckRequest::Live {
						request_id:  "disconnect-request".into(),
						commit_key:  "disconnect-commit".into(),
						action_id:   "a1".into(),
						deadline_at: (std::time::SystemTime::now()
							.duration_since(std::time::UNIX_EPOCH)
							.unwrap()
							.as_millis() + 5_000) as i64,
					})
					.await
			})
		};
		assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::AskSelectedAckRequest(_)));
		ws.close(None).await.unwrap();
		assert_eq!(task.await.unwrap(), AskSelectedAckOutcome::Unknown {
			reason: AskSelectedAckUnknownReason::OriginDisconnected,
		});
		handle.stop();
	}

	#[tokio::test]
	async fn stop_terminalizes_pending_acknowledgement_and_preserves_cancel_reason() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::Hello(ClientHello {
				protocol_version: PROTOCOL_VERSION,
				capabilities:     vec![capabilities::ASK_SELECTED_ACK_V1.into()],
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		wait_for_clients(&handle, 1).await;
		tokio::time::sleep(Duration::from_millis(20)).await;
		let task = {
			let handle = handle.clone();
			tokio::spawn(async move {
				handle
					.request_recovered_ask_selected_ack(AskSelectedAckRequest::Recovery {
						request_id:  "shutdown-request".into(),
						commit_key:  "shutdown-commit".into(),
						session_id:  "s".into(),
						action_id:   "a1".into(),
						deadline_at: (std::time::SystemTime::now()
							.duration_since(std::time::UNIX_EPOCH)
							.unwrap()
							.as_millis() + 5_000) as i64,
					})
					.await
			})
		};
		assert!(matches!(next_server_msg(&mut ws).await, ServerMessage::AskSelectedAckRequest(_)));
		handle.stop();
		assert_eq!(task.await.unwrap(), AskSelectedAckOutcome::Unknown {
			reason: AskSelectedAckUnknownReason::Shutdown,
		});
		assert_eq!(
			handle
				.request_ack(
					AskSelectedAckRequest::Recovery {
						request_id:  "after-stop-request".into(),
						commit_key:  "after-stop-commit".into(),
						session_id:  "s".into(),
						action_id:   "a2".into(),
						deadline_at: (std::time::SystemTime::now()
							.duration_since(std::time::UNIX_EPOCH)
							.unwrap()
							.as_millis() + 5_000) as i64,
					},
					None
				)
				.await,
			AskSelectedAckOutcome::Unknown { reason: AskSelectedAckUnknownReason::Shutdown }
		);
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::AskSelectedAckCancel(AskSelectedAckCancel {
				reason: AskSelectedAckCancelReason::SessionShutdown,
				..
			})
		));
	}

	#[tokio::test]
	async fn live_selected_ack_requires_capability() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		let handle = start(config).await.unwrap();
		let mut replies = handle.take_reply_receiver().expect("forward receiver");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;
		handle.register_ask(ask("a1"), true);
		let _ = next_server_msg(&mut ws).await;
		let reply = Reply {
			id:              "a1".into(),
			answer:          ReplyAnswer::Index(0),
			token:           "secret".into(),
			idempotency_key: None,
		};
		ws.send(Message::Text(serde_json::to_string(&ClientMessage::Reply(reply)).unwrap()))
			.await
			.unwrap();
		let claim = replies.recv().await.expect("claimed reply");
		let outcome = handle
			.request_ask_selected_ack(&claim.reply_receipt_id, AskSelectedAckRequest::Live {
				request_id:  "r1".into(),
				commit_key:  "c1".into(),
				action_id:   "a1".into(),
				deadline_at: 123,
			})
			.await;
		assert_eq!(outcome, AskSelectedAckOutcome::Failed {
			reason: AskSelectedAckFailedReason::Unsupported,
		});
		handle.stop();
	}

	#[tokio::test]
	async fn dropped_host_receiver_terminalizes_claim_instead_of_orphaning_it() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		let handle = start(config).await.unwrap();
		drop(handle.take_reply_receiver().expect("forward receiver"));
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;
		handle.register_ask(ask("a1"), true);
		let _ = next_server_msg(&mut ws).await;
		let reply = Reply {
			id:              "a1".into(),
			answer:          ReplyAnswer::Index(0),
			token:           "secret".into(),
			idempotency_key: None,
		};
		ws.send(Message::Text(serde_json::to_string(&ClientMessage::Reply(reply)).unwrap()))
			.await
			.unwrap();
		assert!(matches!(
			next_server_msg(&mut ws).await,
			ServerMessage::ActionResolved(resolved) if resolved.id == "a1" && resolved.answer.is_none()
		));
		handle.stop();
	}

	#[tokio::test]
	async fn forward_mode_rejects_unknown_action_without_host() {
		let mut config = ServerConfig::new("s", "secret");
		config.forward_replies = true;
		let handle = start(config).await.unwrap();
		let _rx = handle.take_reply_receiver();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;

		let reply = Reply {
			id:              "ghost".into(),
			answer:          ReplyAnswer::Index(0),
			token:           "secret".into(),
			idempotency_key: None,
		};
		ws.send(Message::Text(serde_json::to_string(&ClientMessage::Reply(reply)).unwrap()))
			.await
			.unwrap();
		let rejected = next_server_msg(&mut ws).await;
		assert!(
			matches!(rejected, ServerMessage::ReplyRejected(r) if r.id == "ghost" && r.reason == crate::protocol::RejectReason::UnknownAction)
		);
		handle.stop();
	}

	#[tokio::test]
	async fn writes_and_removes_endpoint_discovery_file() {
		let root = std::env::temp_dir().join(format!(
			"gjc-notif-srv-{}-{}",
			std::process::id(),
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap()
				.as_nanos()
		));
		std::fs::create_dir_all(&root).unwrap();

		let mut config = ServerConfig::new("sess-disc", "secret");
		config.state_root = Some(root.clone());
		let handle = start(config).await.unwrap();

		let path = crate::discovery::endpoint_path(&root, "sess-disc");
		let record = crate::discovery::read_endpoint(&path).expect("endpoint file written");
		assert_eq!(record.port, handle.addr().port());
		assert_eq!(record.token, "secret");
		assert!(record.url.starts_with("ws://127.0.0.1:"));

		handle.stop();
		assert!(crate::discovery::read_endpoint(&path).is_none(), "endpoint removed on stop");
		std::fs::remove_dir_all(&root).ok();
	}

	async fn wait_for_clients(handle: &ServerHandle, n: usize) {
		for _ in 0..200 {
			if handle.client_count() >= n {
				return;
			}
			tokio::time::sleep(std::time::Duration::from_millis(10)).await;
		}
		panic!("clients did not subscribe in time");
	}

	#[tokio::test]
	async fn inbound_user_message_forwards_to_host() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut inbound = handle.take_inbound_receiver().expect("inbound rx");
		let mut ws = connect(&handle, "secret").await;
		let connection_id = next_server_hello(&mut ws)
			.await
			.connection_id
			.expect("connection id");
		wait_for_clients(&handle, 1).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::UserMessage(crate::protocol::UserMessage {
				session_id: "s".into(),
				text:       "keep going".into(),
				token:      "secret".into(),
				update_id:  Some(7),
				thread_id:  Some("topic-1".into()),
				images:     vec![],
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		let got = tokio::time::timeout(std::time::Duration::from_secs(2), inbound.recv())
			.await
			.expect("inbound timed out")
			.expect("inbound channel closed");
		assert_eq!(got.connection_id, connection_id);
		match got.message {
			ClientMessage::UserMessage(u) => {
				assert_eq!(u.text, "keep going");
				assert_eq!(u.update_id, Some(7));
				assert_eq!(u.thread_id.as_deref(), Some("topic-1"));
			},
			other => panic!("expected user_message, got {other:?}"),
		}
		handle.stop();
	}

	#[tokio::test]
	async fn authenticated_ephemeral_turn_forwards_only_to_typed_inbound_receiver() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut inbound = handle.take_inbound_receiver().expect("inbound receiver");
		let mut frames = handle.take_frame_receiver().expect("frame receiver");
		let mut ws = connect(&handle, "secret").await;
		let connection_id = next_server_hello(&mut ws)
			.await
			.connection_id
			.expect("connection id");
		wait_for_clients(&handle, 1).await;
		ws.send(Message::Text(
			serde_json::json!({
				"type": "ephemeral_turn",
				"sessionId": "s",
				"token": "secret",
				"requestId": "btw:123e4567-e89b-42d3-a456-426614174000",
				"updateId": 7,
				"messageId": 9,
				"threadId": "11",
				"question": "What changed?",
			})
			.to_string(),
		))
		.await
		.unwrap();

		let inbound_turn = tokio::time::timeout(std::time::Duration::from_secs(2), inbound.recv())
			.await
			.expect("inbound timed out")
			.expect("inbound channel closed");
		assert_eq!(inbound_turn.connection_id, connection_id);
		match inbound_turn.message {
			ClientMessage::EphemeralTurn(turn) => {
				assert_eq!(turn.session_id, "s");
				assert_eq!(turn.token, "secret");
				assert_eq!(turn.question, "What changed?");
				assert_eq!(turn.request_id, "btw:123e4567-e89b-42d3-a456-426614174000");
				assert_eq!(turn.update_id, 7);
				assert_eq!(turn.message_id, 9);
				assert_eq!(turn.thread_id, "11");
			},
			other => panic!("expected ephemeral_turn, got {other:?}"),
		}

		assert!(
			tokio::time::timeout(std::time::Duration::from_millis(300), frames.recv())
				.await
				.is_err(),
			"authenticated ephemeral turns must not be duplicated to the raw frame receiver"
		);

		for frame in [
			serde_json::json!({
				"type": "ephemeral_turn",
				"sessionId": "s",
				"token": "secret",
				"requestId": "btw:123e4567-e89b-42d3-a456-426614174000",
				"updateId": 7,
				"messageId": 9,
				"threadId": "11",
				"question": "malformed",
				"unexpected": true,
			}),
			serde_json::json!({
				"type": "ephemeral_turn",
				"sessionId": "s",
				"token": "wrong",
				"requestId": "btw:123e4567-e89b-42d3-a456-426614174000",
				"updateId": 7,
				"messageId": 9,
				"threadId": "11",
				"question": "wrong token",
			}),
		] {
			ws.send(Message::Text(frame.to_string())).await.unwrap();
		}
		assert!(
			tokio::time::timeout(std::time::Duration::from_millis(300), inbound.recv())
				.await
				.is_err(),
			"malformed and wrong-token frames must not reach inbound receiver"
		);
		assert!(
			tokio::time::timeout(std::time::Duration::from_millis(300), frames.recv())
				.await
				.is_err(),
			"malformed and wrong-token frames must not reach frame receiver"
		);
		handle.stop();
	}
	#[tokio::test]
	async fn authenticated_ephemeral_turn_cancel_forwards_full_tuple_to_typed_inbound() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut inbound = handle.take_inbound_receiver().expect("inbound rx");
		let mut frames = handle.take_frame_receiver().expect("frame rx");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;
		ws.send(Message::Text(
			serde_json::json!({
				"type": "ephemeral_turn_cancel",
				"sessionId": "s",
				"token": "secret",
				"requestId": "btw:123e4567-e89b-42d3-a456-426614174000",
				"updateId": 7,
				"messageId": 9,
				"threadId": "11",
				"reason": "daemon_shutdown",
			})
			.to_string(),
		))
		.await
		.unwrap();

		let inbound_cancel = tokio::time::timeout(std::time::Duration::from_secs(2), inbound.recv())
			.await
			.expect("cancel timed out")
			.expect("inbound channel closed");
		match inbound_cancel.message {
			ClientMessage::EphemeralTurnCancel(cancel) => {
				assert_eq!(cancel.update_id, 7);
				assert_eq!(cancel.message_id, 9);
				assert_eq!(cancel.thread_id, "11");
			},
			other => panic!("expected ephemeral_turn_cancel, got {other:?}"),
		}
		assert!(
			tokio::time::timeout(std::time::Duration::from_millis(300), frames.recv())
				.await
				.is_err(),
			"authenticated ephemeral turn cancels must not be duplicated to the raw frame receiver"
		);
		ws.send(Message::Text(
			serde_json::json!({
				"type": "ephemeral_turn",
				"sessionId": "s",
				"token": "secret",
				"requestId": "btw:123e4567-e89b-42d3-a456-426614174000",
				"updateId": 7,
				"messageId": 9,
				"threadId": "11",
				"question": "strict",
				"unexpected": true,
			})
			.to_string(),
		))
		.await
		.unwrap();
		ws.send(Message::Text(
			serde_json::json!({
				"type": "ephemeral_turn",
				"sessionId": "s",
				"token": "wrong",
				"requestId": "btw:123e4567-e89b-42d3-a456-426614174000",
				"updateId": 7,
				"messageId": 9,
				"threadId": "11",
				"question": "strict",
			})
			.to_string(),
		))
		.await
		.unwrap();
		assert!(
			tokio::time::timeout(std::time::Duration::from_millis(300), frames.recv())
				.await
				.is_err()
		);
		handle.stop();
	}
	#[tokio::test]
	async fn inbound_control_command_forwards_to_host() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut inbound = handle.take_inbound_receiver().expect("inbound rx");
		let mut ws = connect(&handle, "secret").await;
		let connection_id = next_server_hello(&mut ws)
			.await
			.connection_id
			.expect("connection id");
		wait_for_clients(&handle, 1).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::ControlCommand(crate::protocol::ControlCommand {
				session_id: "s".into(),
				token:      "secret".into(),
				request_id: "r1".into(),
				update_id:  Some(8),
				thread_id:  Some("topic-1".into()),
				command:    serde_json::json!({ "name": "context" }),
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		let got = tokio::time::timeout(std::time::Duration::from_secs(2), inbound.recv())
			.await
			.expect("inbound timed out")
			.expect("inbound channel closed");
		assert_eq!(got.connection_id, connection_id);
		match got.message {
			ClientMessage::ControlCommand(c) => {
				assert_eq!(c.request_id, "r1");
				assert_eq!(c.update_id, Some(8));
				assert_eq!(c.command["name"], "context");
			},
			other => panic!("expected control_command, got {other:?}"),
		}
		handle.stop();
	}

	#[tokio::test]
	async fn inbound_user_message_wrong_token_is_dropped() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut inbound = handle.take_inbound_receiver().expect("inbound rx");
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;
		ws.send(Message::Text(
			serde_json::to_string(&ClientMessage::UserMessage(crate::protocol::UserMessage {
				session_id: "s".into(),
				text:       "x".into(),
				token:      "WRONG".into(),
				update_id:  None,
				thread_id:  None,
				images:     vec![],
			}))
			.unwrap(),
		))
		.await
		.unwrap();
		let r = tokio::time::timeout(std::time::Duration::from_millis(300), inbound.recv()).await;
		assert!(r.is_err(), "wrong-token inbound must not forward");
		handle.stop();
	}

	#[tokio::test]
	async fn session_ready_is_advertised_buffered_and_replayed() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();

		// A client connected before readiness sees it broadcast live.
		let mut early = connect(&handle, "secret").await;
		let hello = next_server_hello(&mut early).await;
		assert!(
			hello
				.capabilities
				.contains(&capabilities::SESSION_READY.into())
		);
		wait_for_clients(&handle, 1).await;

		handle.push_session_ready(SessionReady {
			session_id:           "s".into(),
			lifecycle_request_id: Some("lc_01".into()),
			startup_prompt_ref:   Some("prompt_lc_01".into()),
			repo:                 Some("gajae-code".into()),
			branch:               Some("feat/x".into()),
			title:                None,
		});
		match next_server_msg(&mut early).await {
			ServerMessage::SessionReady(r) => {
				assert_eq!(r.session_id, "s");
				assert_eq!(r.lifecycle_request_id.as_deref(), Some("lc_01"));
			},
			other => panic!("expected session_ready broadcast, got {other:?}"),
		}

		// A client connecting AFTER readiness still gets it replayed on connect.
		let mut late = connect(&handle, "secret").await;
		next_server_hello(&mut late).await;
		match next_server_msg(&mut late).await {
			ServerMessage::SessionReady(r) => assert_eq!(r.session_id, "s"),
			other => panic!("expected replayed session_ready, got {other:?}"),
		}
		handle.stop();
	}
	#[tokio::test]
	async fn release_idle_requires_host_opt_in_and_forwards_control_unchanged() {
		for enabled in [false, true] {
			let mut config = ServerConfig::new("s", "secret");
			config.idle_release_v1 = enabled;
			let handle = start(config).await.unwrap();
			let mut frames = handle.take_frame_receiver().unwrap();
			let mut ws = connect(&handle, "secret").await;
			let hello = next_server_hello(&mut ws).await;
			assert_eq!(
				hello
					.capabilities
					.iter()
					.any(|c| c == "session.release_idle.v1"),
				enabled
			);
			if enabled {
				let raw = r#"{"type":"control_request","id":"r1","operation":"session.release_idle","input":{"sessionId":"s"}}"#;
				ws.send(Message::Text(raw.into())).await.unwrap();
				let (source, frame) =
					tokio::time::timeout(std::time::Duration::from_secs(2), frames.recv())
						.await
						.unwrap()
						.unwrap();
				assert_eq!(Some(source), hello.connection_id);
				assert_eq!(frame, raw);
			}
		}
	}

	#[tokio::test]
	async fn v3_frames_keep_connection_identity_and_direct_sends_do_not_broadcast() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut frames = handle.take_frame_receiver().expect("frame receiver");
		let mut a = connect(&handle, "secret").await;
		let a_id = next_server_hello(&mut a)
			.await
			.connection_id
			.expect("connection id");
		let mut b = connect(&handle, "secret").await;
		next_server_hello(&mut b)
			.await
			.connection_id
			.expect("connection id");
		a.send(Message::Text(r#"{"type":"register_provider","id":"r1"}"#.into()))
			.await
			.unwrap();
		let (source, raw) = tokio::time::timeout(std::time::Duration::from_secs(2), frames.recv())
			.await
			.expect("frame timeout")
			.expect("frame forwarded");
		assert_eq!(source, a_id);
		assert_eq!(raw, r#"{"type":"register_provider","id":"r1"}"#);
		assert!(
			handle
				.send_to(&a_id, r#"{"type":"register_provider_result","leaseId":"l1"}"#.into())
				.is_ok()
		);
		let directed = tokio::time::timeout(std::time::Duration::from_secs(2), a.next())
			.await
			.expect("directed send timeout")
			.expect("socket open")
			.expect("ws message");
		assert!(matches!(directed, Message::Text(text) if text.contains("leaseId")));
		assert!(
			tokio::time::timeout(std::time::Duration::from_millis(300), b.next())
				.await
				.is_err()
		);
		handle.stop();
	}
	#[tokio::test]
	async fn directed_tool_frames_require_negotiated_capability() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut legacy = connect(&handle, "secret").await;
		let legacy_id = next_server_hello(&mut legacy)
			.await
			.connection_id
			.expect("connection id");
		send_hello(&mut legacy, vec![]).await;
		let mut capable = connect(&handle, "secret").await;
		let capable_id = next_server_hello(&mut capable)
			.await
			.connection_id
			.expect("connection id");
		send_hello(&mut capable, vec![capabilities::TOOL_ACTIVITY_V1.into()]).await;
		wait_for_clients(&handle, 2).await;

		let frame =
			r#"{"type":"tool_activity","toolCallId":"c1","toolName":"read","phase":"started"}"#;
		assert!(handle.send_to(&legacy_id, frame.into()).is_err());
		assert!(
			tokio::time::timeout(std::time::Duration::from_millis(300), legacy.next())
				.await
				.is_err()
		);
		assert!(handle.send_to(&capable_id, frame.into()).is_ok());
		let delivered = tokio::time::timeout(std::time::Duration::from_secs(2), capable.next())
			.await
			.expect("directed send timeout")
			.expect("socket open")
			.expect("ws message");
		assert!(matches!(delivered, Message::Text(text) if text.contains("tool_activity")));
		handle.stop();
	}
	#[tokio::test]
	async fn directed_awaiting_input_requires_its_own_capability() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut updates = handle.take_capability_receiver().unwrap();
		let mut tool_only = connect(&handle, "secret").await;
		let tool_id = next_server_hello(&mut tool_only)
			.await
			.connection_id
			.unwrap();
		send_hello(&mut tool_only, vec![capabilities::TOOL_ACTIVITY_V2.into()]).await;
		let mut capable = connect(&handle, "secret").await;
		let capable_id = next_server_hello(&mut capable).await.connection_id.unwrap();
		send_hello(&mut capable, vec![capabilities::AWAITING_INPUT_V1.into()]).await;
		for _ in 0..2 {
			timeout(Duration::from_secs(2), updates.recv())
				.await
				.unwrap()
				.unwrap();
		}
		let frame = r#"{"type":"awaiting_input","sessionId":"s","toolCallId":"c","toolName":"bash","kind":"browser_auth"}"#;
		assert!(handle.send_to(&tool_id, frame.into()).is_err());
		assert!(
			timeout(Duration::from_millis(100), tool_only.next())
				.await
				.is_err()
		);
		assert!(handle.send_to(&capable_id, frame.into()).is_ok());
		assert!(matches!(next_server_msg(&mut capable).await, ServerMessage::AwaitingInput(_)));
		handle.stop();
	}

	#[tokio::test]
	async fn oversized_text_frame_closes_only_the_offending_client() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut oversized = connect(&handle, "secret").await;
		next_server_hello(&mut oversized).await;
		let mut healthy = connect(&handle, "secret").await;
		next_server_hello(&mut healthy).await;
		wait_for_clients(&handle, 2).await;

		// The server rejects the frame from its length header and closes while
		// the client may still be writing the payload, so the send itself can
		// observe the close as a reset or broken pipe. Either way the offending
		// client is disconnected, which is what this test asserts.
		match oversized
			.send(Message::Text("x".repeat(REQUEST_FRAME_BYTES + 1)))
			.await
		{
			Ok(()) => {},
			Err(tokio_tungstenite::tungstenite::Error::Io(error))
				if matches!(
					error.kind(),
					std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
				) => {},
			Err(error) => panic!("send oversized text frame: {error:?}"),
		}
		match tokio::time::timeout(std::time::Duration::from_secs(2), oversized.next())
			.await
			.expect("oversized client was not closed")
		{
			Some(Ok(Message::Close(Some(frame)))) => {
				assert_eq!(frame.code, CloseCode::Size);
			},
			Some(Err(_)) | None => {},
			Some(Ok(message)) => panic!("unexpected non-close message: {message:?}"),
		}

		healthy
			.send(Message::Text(
				serde_json::to_string(&ClientMessage::Ping(Ping { nonce: "healthy".into() })).unwrap(),
			))
			.await
			.expect("send healthy request");
		assert!(
			matches!(next_server_msg(&mut healthy).await, ServerMessage::Pong(Pong { nonce }) if nonce == "healthy")
		);
		handle.stop();
	}

	#[tokio::test]
	async fn binary_protocol_frame_is_rejected_with_unsupported_data_close() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let mut ws = connect(&handle, "secret").await;
		next_server_hello(&mut ws).await;
		wait_for_clients(&handle, 1).await;

		ws.send(Message::Binary(br#"{"type":"ping"}"#.to_vec()))
			.await
			.expect("send binary protocol frame");
		let rejected = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
			.await
			.expect("binary client was not closed")
			.expect("binary client stream closed without a close frame")
			.expect("binary client close error");
		assert!(
			matches!(rejected, Message::Close(Some(frame)) if frame.code == CloseCode::Unsupported)
		);
		handle.stop();
	}

	#[tokio::test]
	async fn send_failure_after_dispatch_begins_is_transport_ambiguous() {
		let handle = start(ServerConfig::new("s", "secret")).await.unwrap();
		let (tx, mut rx) = mpsc::unbounded_channel::<DirectCommand>();
		handle
			.state
			.connections
			.lock()
			.insert("origin".into(), Connection {
				generation: "generation".into(),
				capabilities: vec![capabilities::ASK_SELECTED_ACK_V1.into()],
				negotiation: Negotiation::Negotiated,
				delivered: None,
				provider_credential: None,
				queued_directed_frames: Arc::new(AtomicUsize::new(0)),
				tx,
			});
		let task = {
			let handle = handle.clone();
			tokio::spawn(async move {
				handle
					.request_ack(
						AskSelectedAckRequest::Recovery {
							request_id:  "send-failure-request".into(),
							commit_key:  "send-failure-commit".into(),
							session_id:  "s".into(),
							action_id:   "a1".into(),
							deadline_at: (std::time::SystemTime::now()
								.duration_since(std::time::UNIX_EPOCH)
								.unwrap()
								.as_millis() + 5_000) as i64,
						},
						Some(("origin".into(), "generation".into())),
					)
					.await
			})
		};
		let direct = rx.recv().await.expect("queued acknowledgement");
		let DirectCommand::Deliver(message, Some(dispatched)) = direct else {
			panic!("expected acknowledgement delivery command");
		};
		assert!(prepare_direct_ack(&handle.state, &message));
		dispatched.send(false).unwrap();
		assert_eq!(task.await.unwrap(), AskSelectedAckOutcome::Unknown {
			reason: AskSelectedAckUnknownReason::TransportAmbiguous,
		});
		handle.stop();
	}
	#[test]
	fn acknowledgement_registry_linearizes_dispatch_terminal_and_cancel() {
		let mut registry = AckRegistry::default();
		let (waiter, receiver) = oneshot::channel();
		registry.commits.insert("commit".into(), "request".into());
		registry.pending.insert("request".into(), AckPending {
			commit_key: "commit".into(),
			origin: None,
			dispatched: false,
			waiter,
		});
		let delivered = AskSelectedAckOutcome::Delivered { message_id: 42 };
		let unknown =
			AskSelectedAckOutcome::Unknown { reason: AskSelectedAckUnknownReason::HostTimeout };
		assert!(registry.begin_dispatch("request"));
		let (actual, finished) = registry.finish("request", delivered.clone());
		assert_eq!(actual, delivered);
		assert!(finished.expect("first settlement").2);
		assert!(!registry.begin_dispatch("request"));
		assert_eq!(registry.finish("request", unknown).0, delivered);
		let cancelled =
			AskSelectedAckOutcome::Failed { reason: AskSelectedAckFailedReason::Cancelled };
		assert_eq!(registry.cancel("request", "commit", cancelled.clone()).0, delivered);
		assert_eq!(
			registry
				.cancel("request", "wrong-commit", cancelled.clone())
				.0,
			cancelled
		);
		assert_eq!(receiver.blocking_recv().unwrap(), delivered);
	}
}
