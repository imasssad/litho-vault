/**
 * Image imports. The bundler turns one into a URL served from this app's own origin, which is what
 * the Content-Security-Policy (`img-src 'self' data:`) allows; see brand/coinLogos.ts.
 */
declare module "*.png" {
  const src: string;
  export default src;
}
declare module "*.svg" {
  const src: string;
  export default src;
}
