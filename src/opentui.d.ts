// The one module this package uses without depending on it (ARCHITECTURE §3.6).
//
// A TUI plugin's modules are loaded through the host's own Bun plugin, which maps `@opentui/core`
// and `solid-js` to the instances the host renders with (`createRuntimePlugin`, `@opentui/core`,
// `runtime-plugin`). So the class below is the host's own at run time, while the dependency is the
// host's to carry: this package ships sources with no build step and no rendering dependency, and
// declaring the shape it uses keeps that true. The two exports are types this package names; only
// `TextRenderable` is ever constructed, and only through a value import resolved by the host.
declare module "@opentui/core" {
  /**
   * The host's render context, which is what a slot claim is given: opaque here because this
   * package only ever hands it back to the host.
   */
  export interface RenderContext {}

  /** The host's text renderable, which is what a `<text>` element is. */
  export class TextRenderable {
    constructor(context: RenderContext, options: { readonly content?: string })
  }
}
