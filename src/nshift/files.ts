import { z } from 'zod/v4';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';

/**
 * Labels and documents as files. nShift answers them as base64 inside JSON; this server gives each as an MCP
 * embedded resource (a file the client can save, print or attach), and the answer's data only names the files. The
 * base64 is never put in the text, where it would only cost the AI's context.
 */

/** An MCP embedded resource: one file. */
export interface FileBlock {
  type: 'resource';
  resource: { uri: string; mimeType: string; blob: string };
}

/** What a file tool's handler returns: the files, kept apart from the data until the result is built. */
export interface FileAnswer {
  files: Array<{ uri: string; name: string; mimeType: string; blob: string }>;
}

export const fileOutputShape = {
  copies: z.boolean().describe('True when nShift made fresh copies (the documents it made at printing are kept for one hour).'),
  documents: z
    .array(z.strictObject({ pdfId: z.string().nullable(), description: z.string().nullable().describe('e.g. Label, Waybill.') }))
    .describe('The documents nShift has for the shipment.'),
  files: z
    .array(
      z.strictObject({
        name: z.string(),
        mimeType: z.string(),
        sizeBytes: z.number().describe('Size of the file in bytes.'),
        uri: z.string().describe('The file, attached to this answer as a resource with this address.'),
      }),
    )
    .describe('The files, attached to this answer; save, print or send them on from there.'),
};

const MIME: Readonly<Record<string, { mimeType: string; extension: string }>> = {
  pdf: { mimeType: 'application/pdf', extension: 'pdf' },
};

/** Base64 as nShift sends it, without whitespace; null when it is not base64. */
function base64(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, '');
  return clean.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(clean) ? clean : null;
}

const sizeOf = (blob: string) => Math.floor((blob.length * 3) / 4) - (blob.endsWith('==') ? 2 : blob.endsWith('=') ? 1 : 0);

/** Split a file answer into the data (the files named, and any other fields) and the resource blocks; null for any other answer. */
export function splitFiles(data: unknown): { data: { files: Array<{ name: string; mimeType: string; sizeBytes: number; uri: string }> } & Record<string, unknown>; blocks: FileBlock[] } | null {
  const files = (data as Partial<FileAnswer> | null)?.files;
  if (!Array.isArray(files)) return null;
  const { files: _files, ...rest } = data as FileAnswer & Record<string, unknown>;
  return {
    data: { ...rest, files: files.map(f => ({ name: f.name, mimeType: f.mimeType, sizeBytes: sizeOf(f.blob), uri: f.uri })) },
    blocks: files.map(f => ({ type: 'resource', resource: { uri: f.uri, mimeType: f.mimeType, blob: f.blob } })),
  };
}

/** The most documents one call answers as files. */
export const MAX_FILES = 20;

/**
 * The documents of one shipment (labels, waybills, customs papers) as PDF files. nShift keeps the documents it made
 * for one hour (GET .../pdfs); after that it makes fresh copies (POST .../pdfs), which changes nothing on the shipment.
 */
export async function shipmentLabels(client: UpstreamClient, input: { shipmentId: string; labelMedia?: string }): Promise<FileAnswer & { copies: boolean; documents: Array<{ pdfId: string | null; description: string | null }> }> {
  const id = encodePathParam(input.shipmentId, 'shipmentId');
  let rows = await client.get<unknown>(`/shipments/${id}/pdfs`, { inlinePdf: true });
  let copies = false;
  if (!Array.isArray(rows) || rows.length === 0) {
    const media = input.labelMedia && input.labelMedia.startsWith('laser') ? input.labelMedia : 'laser-a4';
    rows = await client.post<unknown>(`/shipments/${id}/pdfs`, { target1Media: media, target1Type: 'pdf', target1XOffset: 0, target1YOffset: 0 }, { inlinePdf: true });
    copies = true;
  }
  const files: FileAnswer['files'] = [];
  const documents: Array<{ pdfId: string | null; description: string | null }> = [];
  (Array.isArray(rows) ? rows : []).slice(0, MAX_FILES).forEach((row, index) => {
    const r = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
    const pdfId = typeof r.id === 'string' && /^[0-9]{1,18}$/.test(r.id) ? r.id : null;
    const description = typeof r.description === 'string' ? r.description.slice(0, 60) : null;
    documents.push({ pdfId, description });
    const blob = base64(r.pdf);
    if (!blob) return;
    const name = `shipment-${id}-${pdfId ?? index + 1}.pdf`;
    files.push({ uri: `nshift://shipments/${id}/pdfs/${name}`, name, mimeType: MIME.pdf!.mimeType, blob });
  });
  return { files, copies, documents };
}
