import { FileIcon } from "lucide-react";
import { Attachment, AttachmentContent, AttachmentMedia, AttachmentTitle } from "@/components/ui/attachment";

const REMOTE = /^https?:/i;

export function Media({ type, mediaType, data }: { type: "image" | "audio" | "file"; mediaType: string; data: string }) {
  // As in Markdown: a remote address is not loaded by itself.
  if (REMOTE.test(data)) return <a className="underline underline-offset-2 wrap-anywhere" href={data} target="_blank" rel="noreferrer noopener">{data}</a>;
  const source = data.startsWith("data:") ? data : `data:${mediaType};base64,${data}`;
  if (type === "image") return <img src={source} alt="" className="max-h-80 max-w-full rounded-lg border" />;
  if (type === "audio") return <audio controls src={source} className="max-w-full" />;
  return (
    <Attachment size="sm">
      <AttachmentMedia><FileIcon /></AttachmentMedia>
      <AttachmentContent><AttachmentTitle>{mediaType}</AttachmentTitle></AttachmentContent>
    </Attachment>
  );
}
