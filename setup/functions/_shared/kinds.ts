// Which files file search reads, by their content type or their name's extension. extract.ts reads each kind; the
// intake, which saves a copied email's attachments, uses this alone, so it loads none of the readers.

export type Kind = "pdf" | "sheet" | "ods" | "word" | "markdown" | "text";

export function kindOf(contentType: string | null, name: string): Kind | null {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  const ext = name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  if (type === "application/pdf" || ext === ".pdf") return "pdf";
  if (type === "application/vnd.oasis.opendocument.spreadsheet" || ext === ".ods") return "ods";
  if (type.includes("spreadsheetml") || type === "application/vnd.ms-excel" || ext === ".xlsx" || ext === ".xls") return "sheet";
  if (type.includes("wordprocessingml") || ext === ".docx") return "word";
  if (type === "text/markdown" || ext === ".md") return "markdown";
  if (type.startsWith("text/") || type === "application/json" || [".txt", ".csv", ".tsv", ".json"].includes(ext)) return "text";
  return null;
}
