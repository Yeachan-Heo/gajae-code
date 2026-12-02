# Antigravity OAuth Implementation Diff Report

## Summary
Porting Antigravity OAuth implementation from omp (oh-my-pi) into GJC. The omp implementation is more sophisticated with better error handling, timeout management, and support for user cancellation via abort signals.

---

## Implementation Differences

### 1. **Cloud Code Assist Endpoint**
- **omp**: `https://daily-cloudcode-pa.googleapis.com` (daily/staging)
- **GJC**: `https://cloudcode-pa.googleapis.com` (live/production)
- **Decision**: Keep GJC's production endpoint as it's the stable target

### 2. **Response Validation & Error Handling**

#### omp Approach
- Uses **arktype schema validation** for structured type-safe response parsing
- Defines explicit schema types: `loadCodeAssistResponseSchema`, `onboardOperationSchema`
- Throws `AIError.OAuthError` with categorized `kind` field (`provisioning`, `validation`, `timeout`, etc.)
- Tracks provider, status, and error context in structured error objects

**omp Error Response Example**:
```typescript
interface OAuthErrorOptions {
  kind?: OAuthErrorKind; // "provisioning" | "timeout" | "validation" | etc
  provider?: string;
  status?: number;
  cause?: unknown;
  definitive?: boolean;
}

throw new AIError.OAuthError(`loadCodeAssist failed: ${errorText}`, {
  kind: "provisioning",
  provider: PROVIDER,
  status: response.status,
});
```

#### GJC Current Approach
- Uses inline interfaces with optional fields
- Throws generic `Error` with message strings
- No structured error classification

**GJC Error Response Example**:
```typescript
throw new Error(`loadCodeAssist failed: ${loadResponse.status} ${loadResponse.statusText}: ${errorText}`);
```

**Decision**: Enhance GJC error handling to match omp's structured approach with a simplified OAuthError class if tests require it; otherwise, use detailed error messages that capture the information.

### 3. **Long-Running Operation Polling**

#### omp Approach
- **Single 30-second timeout** for entire provisioning flow
- **Polls every 1 second** while checking against the deadline
- **Proper timeout handling**: calculates remaining time before each fetch
- Returns explicit error when LRO exceeds timeout
- Fetches operation status via GET `v1internal/{operationName}`

**omp Polling Logic**:
```typescript
const deadline = Date.now() + ONBOARD_TIMEOUT_MS; // 30s
while (true) {
  if (operation.done) break;
  await raceWithSignal(
    Bun.sleep(Math.min(ONBOARD_POLL_INTERVAL_MS, remainingOnboardTime(deadline))),
    context.signal
  );
  // Poll the operation status via GET
  operation = await requestCloudCodeAssist({
    url: `${OPERATIONS_URL}/${operationName}`,
    method: "GET",
    timeoutMs: remainingOnboardTime(deadline),
  });
}
```

#### GJC Current Approach
- **Fixed retry loop**: tries up to 5 times
- **Fixed 2-second interval** between retries
- **No deadline-based timeout**
- Calls `v1internal:onboardUser` endpoint each time (not polling operation status)

**GJC Retry Logic**:
```typescript
for (let attempt = 1; attempt <= PROJECT_ONBOARD_MAX_ATTEMPTS; attempt += 1) {
  if (attempt > 1) {
    await Bun.sleep(PROJECT_ONBOARD_INTERVAL_MS); // 2s
  }
  const operation = await fetch(`${endpoint}/v1internal:onboardUser`, {
    method: "POST",
    // ...
  });
}
```

**Decision**: Adopt omp's deadline-based polling model with proper timeout and operation status checking via GET.

### 4. **Free Tier Eligibility & Ineligible Tier Handling**

#### omp Approach
- Checks if user has access to free tier via `allowedTiers`
- Detects ineligible tier with reason message and validation URL
- Throws descriptive error with validation URL when user is ineligible (e.g., account restrictions)
- Calls `loadCodeAssist` twice:
  1. Initial call with just metadata
  2. Refresh call with discovered projectId (if paidTier not present)

**omp Eligibility Check**:
```typescript
function isFreeTierAllowed(payload: LoadCodeAssistResponse): boolean {
  return payload.allowedTiers?.some(tier => tier.id === FREE_TIER_ID) === true;
}

function getFreeTierIneligibility(...): {reasonMessage, validationUrl} | undefined {
  const tier = payload.ineligibleTiers?.find(candidate => candidate.tierId === FREE_TIER_ID);
  return {
    reasonMessage: tier?.reasonMessage,
    validationUrl: tier?.validationUrl,
  };
}
```

#### GJC Current Approach
- Attempts to use tier from `allowedTiers` or falls back to `TIER_LEGACY`
- No validation of tier eligibility
- No handling of ineligible tiers
- Single `loadCodeAssist` call

**Decision**: Adopt omp's tier eligibility checking and handle ineligible-tier case with proper error messaging.

### 5. **User-Agent & Request Headers**

#### omp Approach
- **User-Agent Format**: `antigravity/hub/2.26.0 (aidev_client; os_type=darwin; arch=arm64; cl=1005016104)`
- **Headers Include Accept-Encoding**: `getAntigravityHeaders()` returns both User-Agent and `Accept-Encoding: gzip`
- **Dynamic Version Discovery**: Can fetch latest version from update manifest
- **Environment Overrides**: `PI_AI_ANTIGRAVITY_VERSION`, `PI_AI_ANTIGRAVITY_CL`, `PI_AI_ANTIGRAVITY_OS`, `PI_AI_ANTIGRAVITY_ARCH`
- **Platform-Specific**: Maps host OS to native build (macOS → darwin/arm64, Linux → linux/amd64, Windows → windows/amd64)

**omp getAntigravityHeaders()**:
```typescript
export function getAntigravityHeaders(userAgent?: string): {
  "User-Agent": string;
  "Accept-Encoding": string;
} {
  return {
    "User-Agent": userAgent || getAntigravityUserAgent(),
    "Accept-Encoding": "gzip"
  };
}
```

#### GJC Current Approach
- **User-Agent Format**: `antigravity/cli/1.3.4 (os_type=darwin; arch=arm64; aidev_client; auth_method=oauth)`
- **Only Returns User-Agent** in `getAntigravityRequestHeaders()`
- **Fixed Version**: DEFAULT_GEMINI_CLI_VERSION = "0.61.0"
- **Limited Environment Override**: Only `PI_AI_ANTIGRAVITY_USER_AGENT`

**GJC getAntigravityRequestHeaders()**:
```typescript
export const getAntigravityRequestHeaders = () => ({
  "User-Agent": getAntigravityUserAgent(),
});
```

**Decision**: 
- Update GJC's `getAntigravityUserAgent()` to use the more current omp format: `antigravity/hub/{VERSION} (aidev_client; os_type={os}; arch={arch}; cl={cl})`
- Add Accept-Encoding header support for requests
- Keep the simpler version discovery (no manifest fetch) for now; use a pinned version

### 6. **Abort Signal Support for User Cancellation**

#### omp Approach
- Passes `AbortSignal` through the entire oauth flow
- Each request is composable with timeout signal via `AbortSignal.any()`
- Checks signal in tight loops to surface `LoginCancelledError`
- Supports race against timeout and user cancellation signals

**omp Cancellation Pattern**:
```typescript
export async function oauthFetch(..., { signal, timeoutMs }): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  return fetch(url, { ...init, signal: requestSignal });
}
```

#### GJC Current Approach
- No abort signal support in oauth flow
- No user cancellation mechanism during provisioning

**Decision**: Add abort signal support and timeout management via `AbortSignal.timeout()` and `AbortSignal.any()`.

### 7. **Project Discovery Flow**

#### omp Approach (Multi-step with Eligibility Checks)
1. Load code assist (check account status and tier eligibility)
2. Assert free tier is allowed
3. If no current tier, onboard user to free tier (with LRO polling)
4. Refresh load code assist to get the provisioned project

**omp Flow**:
```typescript
const initial = await loadCodeAssist(context);
assertFreeTierEligible(initial);
if (!hasMessageField(initial, "currentTier")) {
  await onboardUser(context); // LRO polling with 30s timeout
}
const refreshed = await loadCodeAssist(context);
const projectId = extractProjectId(refreshed);
```

#### GJC Current Approach (Simpler)
1. Load code assist with metadata
2. If no existing project, onboard with retries (5x, 2s interval)
3. Return project ID

**GJC Flow**:
```typescript
const loadPayload = await loadCodeAssist(endpoint, headers);
const existingProject = readProjectId(loadPayload.cloudaicompanionProject);
if (existingProject) return existingProject;
const tierId = getDefaultTierId(loadPayload.allowedTiers);
return onboardProjectWithRetries(endpoint, headers, ...);
```

**Decision**: Adopt omp's multi-step approach with eligibility checking and proper timeout-based polling.

### 8. **Refresh Token Handling**

Both implementations are identical:
- POST to `https://oauth2.googleapis.com/token` with `grant_type: refresh_token`
- Return new access token with TTL
- Preserve refresh token from response or use original

No changes needed.

---

## Migration Strategy

### Phase 1: Structure Updates
1. ✅ Update `packages/ai/src/providers/google-gemini-headers.ts`:
   - Enhance `getAntigravityUserAgent()` to use new format
   - Add `getAntigravityHeaders()` with Accept-Encoding

2. Update `packages/ai/src/utils/oauth/google-oauth-shared.ts`:
   - Add timeout and abort signal support
   - Add helper functions for checking cancelled state

3. Update `packages/ai/src/utils/oauth/google-antigravity.ts`:
   - Migrate to new discovery flow with eligibility checks
   - Replace retry loop with deadline-based polling
   - Add proper error handling with detailed messages

### Phase 2: Testing
- Run focused tests: `bun test packages/ai/test/antigravity*.test.ts`
- Verify oauth flow with new timeout management
- Verify tier eligibility handling

### Phase 3: PR & Review
- Push to branch
- Open PR with this diff report in the body
- Do not merge (per task requirements)

---

## Code Changes Summary

### Key Files to Modify
1. `packages/ai/src/providers/google-gemini-headers.ts` - User-Agent and headers
2. `packages/ai/src/utils/oauth/google-oauth-shared.ts` - Timeout/signal support
3. `packages/ai/src/utils/oauth/google-antigravity.ts` - Main oauth flow
4. Tests: `packages/ai/test/antigravity*.test.ts` - Verify new behavior

### Breaking Changes
- None: OAuth behavior is enhanced, not changed in observable ways
- Internal timeout changed from 10s (5×2s) to 30s single window
- More restrictive tier eligibility checking (may reject previously-accepted accounts)

### Backward Compatibility
- Refresh token flow unchanged
- Project ID still returned as before
- Error messages are more detailed but surface appropriately
