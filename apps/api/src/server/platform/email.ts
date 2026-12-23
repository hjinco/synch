export type OutgoingEmail = {
  from: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
};

export type EmailSender = {
  send(message: OutgoingEmail): Promise<unknown>;
};

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char] ?? char);
}
