/** Agent-written text shown in a terminal: control characters other than newlines and tabs are replaced. */
export function printable(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "\ufffd");
}
