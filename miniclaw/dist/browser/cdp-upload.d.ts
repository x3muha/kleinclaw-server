export declare const MAX_UPLOAD_BYTES: number;
export declare function uploadPayload(files: string[]): Promise<Array<{
    name: string;
    type: string;
    data: string;
}>>;
export declare const TRANSFER_INPUT_FILES_FUNCTION = "function (files) {\n  const transfer = new DataTransfer();\n  for (const file of files) {\n    const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));\n    transfer.items.add(new File([bytes], file.name, { type: file.type }));\n  }\n  this.files = transfer.files;\n  this.dispatchEvent(new Event(\"input\", { bubbles: true }));\n  this.dispatchEvent(new Event(\"change\", { bubbles: true }));\n}";
