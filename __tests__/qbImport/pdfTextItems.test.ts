// @vitest-environment node
import PDFDocument from 'pdfkit'
import { describe, expect, it } from 'vitest'

import { readPdfTextItems, type PdfjsLoader } from '../../lib/pdfTextItems'

// Node has no worker URL to give pdf.js, so the test loads the legacy build, which
// reads in the same thread. The browser path differs only in where the worker comes from.
const loadLegacy: PdfjsLoader = () => import('pdfjs-dist/legacy/build/pdf.mjs')

function drawPdf(draw: (doc: InstanceType<typeof PDFDocument>) => void): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 0 })
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => {
      const bytes = Buffer.concat(chunks)
      resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    })
    doc.on('error', reject)
    draw(doc)
    doc.end()
  })
}

describe('readPdfTextItems', () => {
  it('reads positioned text from a PDF made with pdfkit', async () => {
    const data = await drawPdf((doc) => {
      doc.font('Helvetica').fontSize(10)
      doc.text('INVOICE', 402, 200, { lineBreak: false })
      doc.text('EX1001', 489, 200, { lineBreak: false })
      doc.text('Widget Box', 22, 300, { lineBreak: false })
      doc.addPage()
      doc.text('Page 2 of 2', 288, 800, { lineBreak: false })
    })

    const result = await readPdfTextItems(data, 'drawn.pdf', loadLegacy)
    if (result.ok === false) throw new Error(`refused: ${result.reason}`)

    expect(result.pages).toHaveLength(2)
    const find = (str: string) => result.pages.flat().find((it) => it.str === str)
    const invoice = find('INVOICE')
    const number = find('EX1001')
    const widget = find('Widget Box')
    expect(invoice?.x).toBeCloseTo(402, 0)
    expect(number?.x).toBeCloseTo(489, 0)
    expect(widget?.x).toBeCloseTo(22, 0)
    expect(number?.y).toBeCloseTo(invoice?.y ?? Number.NaN, 1)
    expect(widget?.y ?? Infinity).toBeLessThan(invoice?.y ?? -Infinity)
    expect(widget?.width ?? 0).toBeGreaterThan(0)
    expect(result.pages[1].map((it) => it.str)).toEqual(['Page 2 of 2'])
  })

  it('refuses a PDF with no text as a scanned image', async () => {
    const data = await drawPdf((doc) => {
      doc.rect(50, 50, 100, 100).fill('#000000')
    })

    const result = await readPdfTextItems(data, 'scan.pdf', loadLegacy)

    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/scan\.pdf.*scanned/i) })
  })

  it('refuses a file that is not a PDF', async () => {
    const result = await readPdfTextItems(new TextEncoder().encode('not a pdf').buffer as ArrayBuffer, 'fake.pdf', loadLegacy)

    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/fake\.pdf.*could not read/i) })
  })
})
