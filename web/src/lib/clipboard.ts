/** Copies a text and says whether that worked. */
export async function toClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Browsers inside other apps refuse that. The old way still works there, from a field that can be selected: while a
    // window stands over the page, only one inside of it can. The field may hold a key, so it goes in any case.
    const field = Object.assign(document.createElement("textarea"), { value: text });
    ([...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body).append(field);
    try {
      field.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
    }
  }
}
