/** A file attachment converted for the model (data URI), independent of where it came from. */
export interface ConvertedFile {
  /** Stable source ID (e.g. Slack file ID), used to avoid re-sending a file a session already has. */
  id?: string;
  mime: string;
  filename: string;
  dataUri: string;
  sizeBytes: number;
}
