import { describe, expect, it } from "vitest";
import { ImapClient } from "../src/imap.js";
import type { ImapConnection } from "../src/imap-conn.js";
import { fetchMap, findPdfParts, parseResponse, type ImapValue } from "../src/imap-proto.js";
import { absenderErlaubt, belegDomains, domainVon, rechnungsTeil } from "../src/maske.js";

const b = (s: string) => new TextEncoder().encode(s);
const TEXT = '("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 20 1 NIL NIL NIL)';
const pdf = (name: string, sub = "PDF") => `("APPLICATION" "${sub}" ("NAME" "${name}") NIL NIL "BASE64" 12 NIL ("ATTACHMENT" ("FILENAME" "${name}")) NIL)`;
const struktur = (s: string) => fetchMap((parseResponse(b(`* 1 FETCH (UID 7 BODYSTRUCTURE ${s})\r\n`)) as { tokens: ImapValue[] }).tokens[2] as ImapValue[]).get("BODYSTRUCTURE");

describe("PDF-Anhänge finden", () => {
  it("Pfad, Name, Kodierung; auch verschachtelt und als octet-stream", () => {
    expect(findPdfParts(struktur(`(${TEXT} ${pdf("a.pdf")} "MIXED")`))).toEqual([{ path: "2", name: "a.pdf", encoding: "base64", size: 12 }]);
    expect(findPdfParts(struktur(`((${TEXT} ${pdf("b.pdf")} "RELATED") ${pdf("c.pdf", "OCTET-STREAM")} ${pdf("d.zip", "OCTET-STREAM")} "MIXED")`)).map((p) => p.path)).toEqual(["1.2", "2"]);
    expect(findPdfParts(struktur(TEXT))).toEqual([]);
  });
  it("Name nur in der Disposition", () => {
    const s = '("APPLICATION" "OCTET-STREAM" NIL NIL NIL "BASE64" 9 NIL ("ATTACHMENT" ("FILENAME" "Factura.pdf")) NIL)';
    expect(findPdfParts(struktur(s))[0]).toMatchObject({ path: "1", name: "Factura.pdf" });
  });
  it("die Rechnung geht vor dem Zahlungsbeleg", () => {
    expect(rechnungsTeil([{ name: "Receipt-1.pdf" }, { name: "Invoice-1.pdf" }])?.name).toBe("Invoice-1.pdf");
    expect(rechnungsTeil([{ name: "x.pdf" }])?.name).toBe("x.pdf");
    expect(rechnungsTeil([])).toBeNull();
  });
});

describe("Absender", () => {
  it("nur die echte Domain zählt, nie Anzeigename oder Teilwort", () => {
    const l = ["example.es"];
    expect(domainVon("Firma <a@Mail.Example.es>")).toBe("mail.example.es");
    expect(absenderErlaubt("a@example.es", l)).toBe(true);
    expect(absenderErlaubt("Firma <a@bulk.example.es>", l)).toBe(true);
    expect(absenderErlaubt('"rechnung@example.es" <x@boese.test>', l)).toBe(false);
    expect(absenderErlaubt("a@notexample.es", l)).toBe(false);
    expect(absenderErlaubt("a@example.es.boese.test", l)).toBe(false);
    expect(absenderErlaubt(null, l)).toBe(false);
  });
  it("Liste wird geprüft, bevor sie in eine IMAP-Suche geht", () => {
    expect(belegDomains(["A.example"])).toEqual(["a.example"]);
    for (const x of [[], ["com"], ['a.b" OR ALL'], "a.b", null, Array(31).fill("a.b")]) expect(() => belegDomains(x)).toThrow();
  });
});

describe("Abruf", () => {
  /** Nachgebauter Server: beantwortet nur die Stück-Abfragen von Teil 2. */
  const client = (inhalt: string, log: string[] = [], kuerzen = 0) => {
    const conn = { command: async (parts: string[]) => {
      const c = parts.join(" "); log.push(c);
      const m = /BODY\.PEEK\[2\]<(\d+)\.(\d+)>/.exec(c);
      if (!m) return { data: [] };
      const s = inhalt.slice(Number(m[1]), Number(m[1]) + Number(m[2]) - kuerzen);
      return { data: [parseResponse(b(`* 1 FETCH (UID 7 BODY[2]<${m[1]}> {${s.length}}\r\n${s})\r\n`))] };
    } };
    return new ImapClient(conn as unknown as ImapConnection);
  };
  it("lädt genau einen Teil in Stücken, liest nur (EXAMINE, PEEK) und entfernt Zeilenumbrüche", async () => {
    const zeile = "QUJD".repeat(19) + "\r\n", inhalt = zeile.repeat(4000), log: string[] = [];
    expect(await client(inhalt, log).partBase64("Alle", 7, "2", inhalt.length)).toBe(inhalt.replace(/\r\n/g, ""));
    expect(log.filter((x) => x.includes("PEEK")).length).toBe(3);
    expect(log[0]).toMatch(/^EXAMINE/);
    expect(log.join("|")).not.toMatch(/SELECT|STORE/);
  });
  it("unvollständiger Teil oder falscher Pfad: Fehler statt halbem PDF", async () => {
    await expect(client("ABCD").partBase64("Alle", 7, "2] BODY[", 4)).rejects.toThrow("bad part path");
    await expect(client("ABCD").partBase64("Alle", 7, "3", 4)).rejects.toThrow("incomplete");
    await expect(client("A".repeat(200000), [], 1).partBase64("Alle", 7, "2", 200000)).rejects.toThrow("incomplete");
  });
});
