import { describe, expect, it } from "bun:test";
import { convertBufferWithMarkit } from "@gajae-code/coding-agent/utils/markit";
import JSZip from "jszip";

async function convertWorkbook(rows: string, sharedStrings: string[] = []) {
	const zip = new JSZip();
	zip.file(
		"xl/workbook.xml",
		'<workbook xmlns:r="r"><sheets><sheet name="Quote" sheetId="1" r:id="rId1"/></sheets></workbook>',
	);
	zip.file(
		"xl/_rels/workbook.xml.rels",
		'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
	);
	zip.file("xl/sharedStrings.xml", `<sst>${sharedStrings.map(text => `<si>${text}</si>`).join("")}</sst>`);
	zip.file("xl/worksheets/sheet1.xml", `<worksheet><sheetData>${rows}</sheetData></worksheet>`);
	return convertBufferWithMarkit(await zip.generateAsync({ type: "uint8array" }), ".xlsx");
}

async function convertSheet(rows: string, sharedStrings: string[] = []): Promise<string> {
	const result = await convertWorkbook(rows, sharedStrings);
	expect(result.error).toBeUndefined();
	return result.content;
}

const text = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const header = `<row r="1">${text("A1", "Item")}${text("B1", "Qty")}${text("C1", "Price")}${text("D1", "Total")}</row>`;

describe("xlsx column alignment", () => {
	it("keeps values under their own header when the file omits empty cells", async () => {
		const content = await convertSheet(
			`${header}<row r="2">${text("A2", "GPU")}<c r="C2"><v>500</v></c><c r="D2"><v>0</v></c></row><row r="3"><c r="D3"><v>900</v></c></row>`,
		);
		expect(content).toBe(
			[
				"## Quote",
				"",
				"| Item | Qty | Price | Total |",
				"| --- | --- | --- | --- |",
				"| GPU |  | 500 | 0 |",
				"|  |  |  | 900 |",
			].join("\n"),
		);
	});

	it("orders columns past Z and follows document order for cells without a reference", async () => {
		const content = await convertSheet(
			`<row>${text("Z1", "z")}${text("AA1", "aa")}<c><v>7</v></c></row><row><c r="AB2"><v>8</v></c></row>`,
		);
		expect(content).toContain("| z | aa | 7 |");
		expect(content).toContain("|  |  | 8 |");
	});

	it("does not pad the table out to a stray far column", async () => {
		const content = await convertSheet(
			`${header}<row r="2">${text("A2", "GPU")}<c r="XFC2" s="1"/><c r="XFD2"><v>1</v></c></row>`,
		);
		expect(content).toContain("| Item | Qty | Price | Total |  |");
		expect(content).toContain("| GPU |  |  |  | 1 |");
	});

	it("keeps pipes and line breaks inside their cell", async () => {
		const content = await convertSheet(
			`${header}<row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2"><v>500</v></c></row>`,
			["<t>A|B\nsecond</t>"],
		);
		expect(content).toContain("| A\\|B<br>second |  | 500 |  |");
	});

	it("escapes a literal backslash before a pipe without splitting the cell", async () => {
		const content = await convertSheet(
			`${header}<row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2"><v>500</v></c></row>`,
			["<t>A\\|B</t>"],
		);
		expect(content).toContain("| A\\\\\\|B |  | 500 |  |");
	});

	it("keeps attributed numeric inline and shared text, including zero", async () => {
		const content = await convertSheet(
			`${header}<row r="2"><c r="A2" t="inlineStr"><is><t xml:space="preserve">123</t></is></c><c r="B2" t="s"><v>0</v></c><c r="C2" t="s"><v>1</v></c><c r="D2" t="inlineStr"><is><t xml:space="preserve">0</t></is></c></row>`,
			['<t xml:space="preserve">456</t>', '<t xml:space="preserve">0</t>'],
		);
		expect(content).toContain("| 123 | 456 | 0 | 0 |");
	});

	it("rejects sparse sheets whose dense table would be too large", async () => {
		const columnRef = (index: number): string => {
			let ref = "";
			while (index > 0) {
				const remainder = (index - 1) % 26;
				ref = String.fromCharCode(65 + remainder) + ref;
				index = Math.floor((index - 1) / 26);
			}
			return ref;
		};
		const rows = Array.from(
			{ length: 1002 },
			(_, index) => `<row><c r="${columnRef(index + 1)}1"><v>${index}</v></c></row>`,
		).join("");
		const result = await convertWorkbook(rows);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("too large to convert");
	});
});
