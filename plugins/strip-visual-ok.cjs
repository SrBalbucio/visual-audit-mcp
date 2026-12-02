/**
 * Babel plugin: keeps visual-audit markers out of production builds.
 *
 * In development it rewrites the ergonomic JSX props
 *
 *     <Card visualOk="overlap-static-siblings; why=stacked cards; until=2027-01-01">
 *
 * into the runtime attribute the scanner reads:
 *
 *     <Card data-visual-ok="overlap-static-siblings; why=stacked cards; until=2027-01-01">
 *
 * In production it removes the prop — and any literal `data-visual-ok` /
 * `data-visual-expect` attribute someone typed by hand — entirely. The
 * attribute then does not exist in the DOM, in the HTML payload, or in the
 * bundle.
 *
 * Usage with @vitejs/plugin-react:
 *
 *   react({
 *     babel: {
 *       plugins: [
 *         ["visual-audit-mcp/plugins/babel", { production: process.env.NODE_ENV === "production" }],
 *       ],
 *     },
 *   })
 *
 * Usage with babel.config.js:
 *
 *   plugins: [["visual-audit-mcp/plugins/babel", { production: !process.env.BABEL_ENV || process.env.BABEL_ENV === "production" }]]
 */
module.exports = function stripVisualOk(api) {
  const t = api.types;

  return {
    name: "strip-visual-ok",
    visitor: {
      JSXOpeningElement(path, state) {
        const production = Boolean(state.opts && state.opts.production);
        if (!t.isJSXIdentifier(path.node.name)) return;

        const attributes = path.node.attributes;
        for (let i = attributes.length - 1; i >= 0; i--) {
          const attr = attributes[i];
          if (!t.isJSXAttribute(attr)) continue;
          if (!t.isJSXIdentifier(attr.name)) continue;

          const name = attr.name.name;
          const isAlias = name === "visualOk" || name === "visualExpect";
          const isRaw = name === "data-visual-ok" || name === "data-visual-expect";
          if (!isAlias && !isRaw) continue;

          if (production) {
            attributes.splice(i, 1);
            continue;
          }

          if (isAlias) {
            attr.name.name = name === "visualOk" ? "data-visual-ok" : "data-visual-expect";
            if (!attr.value) attr.value = t.stringLiteral("*");
          }
        }
      },
    },
  };
};

module.exports.default = module.exports;
