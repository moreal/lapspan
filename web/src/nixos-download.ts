export function nixString(value: string): string {
  return JSON.stringify(value).replaceAll("${", () => "\\${");
}

export function downloadNixModule(filename: string, source: string) {
  const url = URL.createObjectURL(new Blob([source], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
