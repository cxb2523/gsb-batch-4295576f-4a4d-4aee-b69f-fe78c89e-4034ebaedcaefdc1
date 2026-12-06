# SVG gradient import

## Behavior

The 3D preview uses the same solid colors that the 3MF exporter uses. Import linear and radial gradients as an approximate solid color and retain their source definitions. While the shape's paint is a gradient, its shape-list swatch displays the saved colors, stop positions and opacity, using a horizontal linear ramp or a centered radial ramp. This compact swatch identifies the source paint; it does not reproduce the gradient's spatial mapping over the shape.

Use the selected C design: a quiet `Prints as` disclosure under the shape controls shows the solid print color, its hex value and a chevron. Opening it reveals the original gradient as a native range input, a brief explanation of the printing limitation, an automatic-color reset and a Done action. Expand within the list rather than covering adjacent controls with a popover. Slider edits preserve this disclosure and the source swatch, so users can repeatedly choose a print color.

The left square swatch edits the shape's paint. Choosing a color through its native color picker explicitly replaces the gradient with a solid color: clear the shape's gradient reference and ramp position, update the square swatch, and remove its gradient-specific disclosure. Apply this replacement to the existing selection without changing unselected shapes, even when they share a gradient definition. Do not reuse this replacement operation for print-color slider edits.

Dragging the slider updates the material immediately. Store the normalized position in `gradientPosition`, separate from the original definition and printable `color`. A closed/reopened editor retains the position. Always show a clearly outlined thumb, including before hovering or focusing and after resetting. Use a white ring with a dark outer edge so it stays visible over light, dark and saturated stops. An automatic average need not occur anywhere on a multi-stop ramp, so retain the `Auto` mode and use the midpoint only as the initial drag position; opening the editor must not change the print color. Custom colors likewise have no committed ramp position. Clicking the range at its initial midpoint must still select that color. Reset restores the automatic approximation without deleting source data.

Color selection applies the same solid color to the existing selection. Retain the chosen ramp position only for selected shapes using the same source gradient. Reset restores each selected gradient's own average, leaving shapes without gradients unchanged.

"Same source gradient" means identical resolved definitions, not merely a matching id. Stroke expansion yields a fill part and a stroke part that reference one definition, so they are the same source and share slider state. Duplicate ids — sibling groups, expanded `use` instances, or separate defs with the same id — describe different ramps even though `sourceGradient.id` matches; they must not inherit each other's slider positions. A batch drag recolors only parts whose source matches the dragged part's source; other selected parts keep their own automatic colors. Reset already recomputes each part's own ramp average and clears its position, so a batch reset returns every selected gradient to its own automatic color. Slider state is therefore keyed by source identity: `isSameGradientSource` compares the referenced definition strings and resolved stops, not the id alone. Stroke opacity stays the product of element opacity, `stroke-opacity` and the gradient's paint opacity; slider edits change only the solid print color and must never make a translucent stroke opaque.

Keep the selection checkbox beside the source swatch and part number. When the part row is too narrow for two readable numeric fields, move Z offset and depth together to a second line with visible labels. Use the row's available width for this decision. Keep the print-color disclosure below both fields.

Opening, editing or closing the disclosure preserves the checkbox selection. Edits from a selected part apply to the selection. Edits from an unselected part affect that part alone. One slider drag creates one undo step across all affected parts, and resetting to Auto creates a separate step. The editor undo shortcut also works while the slider has focus.

## Key locations

- `src/svg/paint.ts` — paint resolution, gradient provenance and representative colors
- `src/svg/gradient.ts` — sRGB ramp sampling, averaging, source-identity comparison and CSS swatches
- `src/svg/expandStrokes.ts` — stroke expansion and paint-order clipping
- `src/composables/useSvgLoader.ts` — shared import path for uploads and pasted SVG
- `src/types/three-types.ts` — shape color and original gradient data
- `src/components/SvgTo3D.vue` — warning, color picker and batch edits
- `src/components/GradientPrintColor.vue` — persistent print-color disclosure and gradient slider
- `src/components/ModelRenderer.vue` and `ModelExporter.vue` — consume the same solid material color
- `test/svgGradients.test.ts` and `test/gradientEditing.test.ts` — import, export and editing regressions

## Decisions

Keep the printable color in `ShapeWithColor.color`. Keep the original paint reference, referenced gradient definitions (including href chains), and resolved stops in `sourceGradient`. A separate `colorOverridden` flag distinguishes an automatic approximation from an explicit color choice; `gradientPosition` distinguishes a point on the ramp from an arbitrary custom color. No exporter-specific material mutation is necessary.

Compute an interval-weighted average over the gradient ramp in sRGB, weighting colors by stop opacity so invisible colors do not dominate. Include the constant-color intervals before the first stop and after the last stop. This is a deterministic approximation of the ramp, not a spatial average over the shape: gradient transforms, radial area, clipping and spread do not alter the approximation. Preserve those parameters in the source definitions for future use. The approximation is opaque, matching solid filament; original stop opacity remains available for paint-order decisions and provenance.

Resolve local `href` and `xlink:href` chains with cycle protection. Honor percentage offsets, nondecreasing stop order, inline stop styles and inherited `currentColor`. Missing references use an explicit SVG fallback color or the import default instead of passing `url(...)` to Three.js Color. External paint servers and arbitrary stylesheet rules are outside this implementation's scope.

Resolve references against the nearest enclosing scope, not only the document root. Stroke expansion clones `use`/`symbol` content per instance, so two instances can each own a same-named local gradient with different stops or a different inherited `currentColor`; each part must keep its own definition. Index gradient ids once per document and pick the closest ancestor that contains a candidate, keeping import linear in nesting depth instead of rescanning subtrees.

Sampling follows the saved stop offsets, holds the first and last colors outside the stop range, and uses the last coincident stop at a hard transition. Interpolate premultiplied sRGB to avoid tinting opaque filament with invisible colors. If the sampled interval is fully transparent, use its unweighted RGB colors so the slider still produces a finite, selectable solid color.

The list swatch keeps its source-gradient background after edits; it identifies the original paint while `color` carries the printable solid color. The 3MF exporter reads materials built from `color`, so exported filament colors must equal each part's current printable color — the list's automatic color before any edit, and the chosen solid color after one.

Gradient references must survive stroke expansion. Do not cut away underlying geometry when any foreground gradient stop is translucent. Keep the original fill/stroke opacity separate from stop opacity while generating paths, avoiding double application. Slider edits retain source data and access to the print-color editor; an explicit solid-paint replacement ends that gradient editing state.

The [SVG paint-server specification](https://www.w3.org/TR/SVG2/pservers.html) defines gradient references, stop inheritance and offset behavior. Read definitions from the source DOM: the current Three.js gradient parser does not correctly normalize percentage stop offsets or inline style precedence.

## Cross-platform component tests

Keep root-relative public asset URLs as browser URLs during component tests. Turning `/logo-dark.svg` into a module import makes Vitest attempt to load a drive-less file URL on Windows before the editor tests can run. Configure this in `vite.config.ts` for Vitest only, preserving relative asset imports, TresJS template options and production asset handling. The editor regression suite must run on both Windows and Ubuntu.
