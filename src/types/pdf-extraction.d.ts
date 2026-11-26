declare module 'pdf-extraction' {
  export interface PdfExtractResult {
    text: string;
    numpages?: number;
    numrender?: number;
    info?: Record<string, unknown>;
  }
  export interface PdfExtractOptions {
    /** Called once per page (in page order); must resolve to that page's text. */
    pagerender?: (pageData: any) => Promise<string>;
    /** Max pages to parse (0 = all). */
    max?: number;
    version?: string;
  }
  export default function pdfExtract(
    dataBuffer: Buffer,
    options?: PdfExtractOptions,
  ): Promise<PdfExtractResult>;
}
