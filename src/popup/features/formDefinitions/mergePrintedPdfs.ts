import { PDFDocument, PDFName } from "@cantoo/pdf-lib";

type PrintedPdf = Pick<File, "name" | "size" | "arrayBuffer">;

export async function mergePrintedPdfs(files: readonly PrintedPdf[]) {
  if (files.length < 2) throw new Error("Choose at least two printed PDFs.");
  if (files.length > 200 || files.reduce((bytes, file) => bytes + file.size, 0) > 100_000_000) {
    throw new Error("Choose up to 200 PDFs with a combined size of 100 MB or less.");
  }

  const combined = await PDFDocument.create();
  for (const file of files) {
    let source: PDFDocument;
    try {
      source = await PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false });
    } catch {
      throw new Error(`${file.name} is unreadable, encrypted, or is not a PDF.`);
    }
    if (source.catalog.has(PDFName.of("AcroForm")) || source.catalog.has(PDFName.of("Perms"))) {
      throw new Error(`${file.name} has interactive fields or signature restrictions. Choose a printed PDF copy.`);
    }
    if (!source.getPageCount()) throw new Error(`${file.name} contains no pages.`);
    if (combined.getPageCount() + source.getPageCount() > 1000) {
      throw new Error("The combined PDF would exceed 1,000 pages. Split the files into smaller batches.");
    }
    for (const page of await combined.copyPages(source, source.getPageIndices())) {
      combined.addPage(page);
    }
  }

  return { bytes: await combined.save(), pages: combined.getPageCount() };
}
