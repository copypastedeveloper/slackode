/** Formats accepted for inline files from chat and tool results. */
export const MODEL_MIMES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf",
]);
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

/** A file attachment converted for the model (data URI), independent of where it came from. */
export interface ConvertedFile {
  mime: string;
  filename: string;
  dataUri: string;
  sizeBytes: number;
}
