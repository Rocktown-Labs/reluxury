export function readFileAsBase64(file: File): Promise<string> {
  // oxlint-disable-next-line promise/avoid-new
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("loadend", () => {
      const result = reader.result as string;
      resolve(result.split(",")[1] ?? "");
    });
    reader.addEventListener("error", reject);
    reader.readAsDataURL(file);
  });
}
