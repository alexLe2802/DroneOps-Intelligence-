// fflate 0.7.3 omits its declarations from the package exports map.
declare module "fflate" {
  export function strToU8(text: string): Uint8Array;
  export function zipSync(files: Record<string, Uint8Array>): Uint8Array;
}
