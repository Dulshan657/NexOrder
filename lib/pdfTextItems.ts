// A PDF -> the text on each page and where it sits. Nothing is interpreted here.
//
// pdf.js is imported only when a PDF is read, so it is a chunk of its own that
// nobody else downloads. Its worker is a same-origin file (CSP `worker-src 'self'`),
// and `isEvalSupported: false` keeps it from compiling fonts with eval.

export interface PdfTextItem {
  /** Left edge, in PDF points from the left of the page. */
  x: number
  /** Baseline, in PDF points from the bottom of the page: higher is further up. */
  y: number
  str: string
  width: number
}

export type PdfTextResult = { ok: true; pages: PdfTextItem[][] } | { ok: false; reason: string }

/** Just what is used of pdf.js, so the browser and the legacy (node) builds both fit. */
interface PdfjsTextItem {
  str: string
  transform: number[]
  width: number
}
interface PdfjsPage {
  getTextContent(): Promise<{ items: unknown[] }>
}
interface PdfjsDocument {
  numPages: number
  getPage(pageNumber: number): Promise<PdfjsPage>
}
interface PdfjsLoadingTask {
  promise: Promise<PdfjsDocument>
  destroy(): Promise<void>
}
export interface PdfjsModule {
  getDocument(source: { data: Uint8Array; isEvalSupported: boolean }): PdfjsLoadingTask
}
export type PdfjsLoader = () => Promise<unknown>

async function loadBrowserPdfjs(): Promise<unknown> {
  const [pdfjs, worker] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ])
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default
  return pdfjs
}

const isTextItem = (item: unknown): item is PdfjsTextItem =>
  typeof item === 'object' && item !== null && typeof (item as PdfjsTextItem).str === 'string' && Array.isArray((item as PdfjsTextItem).transform)

async function pageItems(doc: PdfjsDocument, pageNumber: number): Promise<PdfTextItem[]> {
  const page = await doc.getPage(pageNumber)
  const { items } = await page.getTextContent()
  return items
    .filter(isTextItem)
    .filter((item) => item.str.trim() !== '')
    .map((item) => ({ x: item.transform[4], y: item.transform[5], str: item.str, width: item.width }))
}

export async function readPdfTextItems(
  data: ArrayBuffer,
  fileName: string,
  loadPdfjs: PdfjsLoader = loadBrowserPdfjs,
): Promise<PdfTextResult> {
  let task: PdfjsLoadingTask | null = null
  try {
    const pdfjs = (await loadPdfjs()) as PdfjsModule
    task = pdfjs.getDocument({ data: new Uint8Array(data), isEvalSupported: false })
    const doc = await task.promise
    const pages: PdfTextItem[][] = []
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      pages.push(await pageItems(doc, pageNumber))
    }
    if (pages.every((items) => items.length === 0)) {
      return { ok: false, reason: `${fileName} has no text we can read. It looks like a scanned image: download the invoice from QuickBooks again as a PDF.` }
    }
    return { ok: true, pages }
  } catch {
    return { ok: false, reason: `${fileName}: we could not read this PDF. Check it is an invoice downloaded from QuickBooks and try again.` }
  } finally {
    // Frees the worker and the parsed document; a failure here changes nothing read.
    await task?.destroy().catch(() => undefined)
  }
}
