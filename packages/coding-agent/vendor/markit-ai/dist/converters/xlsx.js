import { XMLParser } from "fast-xml-parser";
import JSZip from "jszip";
const EXTENSIONS = [".xlsx"];
const MIMETYPES = [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
];
export class XlsxConverter {
    name = "xlsx";
    accepts(streamInfo) {
        if (streamInfo.extension && EXTENSIONS.includes(streamInfo.extension))
            return true;
        if (streamInfo.mimetype &&
            MIMETYPES.some((m) => streamInfo.mimetype?.startsWith(m)))
            return true;
        return false;
    }
    async convert(input, _streamInfo) {
        const zip = await JSZip.loadAsync(input);
        const parser = new XMLParser({
            ignoreAttributes: false,
            attributeNamePrefix: "@_",
            textNodeName: "#text",
            processEntities: { maxTotalExpansions: 1_000_000 },
        });
        // Parse shared strings
        const ssXml = await zip.file("xl/sharedStrings.xml")?.async("string");
        const ss = ssXml ? parser.parse(ssXml) : null;
        const siList = ss?.sst?.si;
        const shared = toArray(siList);
        // Parse workbook for sheet names
        const wbXml = await zip.file("xl/workbook.xml")?.async("string");
        if (!wbXml)
            throw new Error("Invalid XLSX: missing workbook.xml");
        const wb = parser.parse(wbXml);
        const sheets = toArray(wb.workbook?.sheets?.sheet);
        // Parse workbook rels to map rIds to sheet files
        const relsXml = await zip
            .file("xl/_rels/workbook.xml.rels")
            ?.async("string");
        const rels = relsXml ? parser.parse(relsXml) : null;
        const relList = toArray(rels?.Relationships?.Relationship);
        const relMap = new Map();
        for (const r of relList) {
            relMap.set(r["@_Id"], r["@_Target"]);
        }
        const sections = [];
        for (const sheet of sheets) {
            const sheetName = sheet["@_name"];
            const rId = sheet["@_r:id"];
            const target = relMap.get(rId);
            if (!target)
                continue;
            const sheetPath = target.startsWith("/")
                ? target.slice(1)
                : `xl/${target}`;
            const sheetXml = await zip.file(sheetPath)?.async("string");
            if (!sheetXml)
                continue;
            const parsed = parser.parse(sheetXml);
            const rows = toArray(parsed.worksheet?.sheetData?.row);
            if (rows.length === 0)
                continue;
            // Extract all rows as string arrays
            const sheetRows = [];
            for (const row of rows) {
                const cells = toArray(row.c);
                const values = new Map();
                let column = 0;
                for (const cell of cells) {
                    column = columnNumber(cell["@_r"]) ?? column + 1;
                    const value = this.getCellValue(cell, shared);
                    if (value !== "")
                        values.set(column, tableCell(value));
                }
                sheetRows.push(values);
            }
            const columns = [...new Set(sheetRows.flatMap((r) => [...r.keys()]))].sort((a, b) => a - b);
            if (columns.length === 0)
                continue;
            if (sheetRows.length * columns.length > MAX_XLSX_TABLE_CELLS)
                throw new Error('XLSX sheet "' + sheetName + '" is too large to convert');
            const tableRows = sheetRows.map((r) => columns.map((c) => r.get(c) ?? ""));
            sections.push(`## ${sheetName}`);
            const [header, ...body] = tableRows;
            const lines = [];
            lines.push(`| ${header.join(" | ")} |`);
            lines.push(`| ${header.map(() => "---").join(" | ")} |`);
            for (const row of body) {
                lines.push(`| ${row.join(" | ")} |`);
            }
            sections.push(lines.join("\n"));
        }
        return { markdown: sections.join("\n\n") };
    }
    getCellValue(cell, shared) {
        // Shared string
        if (cell["@_t"] === "s") {
            return this.getSharedString(shared, Number(cell.v));
        }
        // Inline string
        if (cell["@_t"] === "inlineStr") {
            const is = cell.is;
            if (!is)
                return "";
            if (is.t != null)
                return textValue(is.t);
            if (is.r)
                return toArray(is.r)
                    .map((r) => textValue(r.t))
                    .join("");
            return "";
        }
        // Boolean
        if (cell["@_t"] === "b") {
            return cell.v === 1 || cell.v === "1" ? "TRUE" : "FALSE";
        }
        // Number or formula result
        if (cell.v != null)
            return String(cell.v);
        return "";
    }
    getSharedString(shared, idx) {
        const si = shared[idx];
        if (!si)
            return "";
        // Simple text
        if (si.t != null)
            return textValue(si.t);
        // Rich text runs
        if (si.r) {
            return toArray(si.r)
                .map((r) => textValue(r.t))
                .join("");
        }
        return "";
    }
}
const MAX_XLSX_TABLE_CELLS = 1_000_000;
function columnNumber(reference) {
    const letters = /^[A-Z]+/.exec(reference ?? "")?.[0];
    if (!letters)
        return undefined;
    let column = 0;
    for (const letter of letters)
        column = column * 26 + letter.charCodeAt(0) - 64;
    return column;
}
function tableCell(value) {
    return String(value).replace(/(\\*)\|/g, (match, slashes) => slashes + slashes + "\\|").replace(/\r\n|\r|\n/g, "<br>");
}
function textValue(t) {
    if (t == null)
        return "";
    if (typeof t === "object")
        t = t["#text"];
    return t == null ? "" : String(t);
}
function toArray(val) {
    if (!val)
        return [];
    return Array.isArray(val) ? val : [val];
}
