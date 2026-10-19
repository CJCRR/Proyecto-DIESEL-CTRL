// One-off: extiende los tokens --brand-* a los hex/rgb hard-coded de styles.css.
// Sigue el patrón ya existente en el archivo: var(--brand-primary, <hex original>).
const fs = require('fs');

const file = 'public/styles.css';
let text = fs.readFileSync(file, 'utf8');

// 1) Protege las definiciones de los propios tokens (:root) y las var() existentes.
const defs = [];
text = text.replace(/var\(--brand-[a-z]+,[^)]*\)/g, (m) => {
  defs.push(m);
  return `__VAR_PLACEHOLDER_${defs.length - 1}__`;
});
text = text.replace(/(--brand-(?:primary|secondary|accent):\s*)#[0-9a-fA-F]{3,8}/g, (m, head) => {
  defs.push(m);
  return `__VAR_PLACEHOLDER_${defs.length - 1}__`;
});

let count = 0;
const sub = (from, to) => {
  const parts = text.split(from);
  count += parts.length - 1;
  text = parts.join(to);
};

// 2) Hex → token con el hex original como fallback.
sub('rgba(37, 99, 235, 0.45)', 'color-mix(in srgb, var(--brand-primary, #2563eb) 45%, transparent)');
sub('rgba(37, 99, 235, 0.25)', 'color-mix(in srgb, var(--brand-primary, #2563eb) 25%, transparent)');
sub('rgba(37, 99, 235, 0.15)', 'color-mix(in srgb, var(--brand-primary, #2563eb) 15%, transparent)');
sub('rgba(37, 99, 235, 0.12)', 'color-mix(in srgb, var(--brand-primary, #2563eb) 12%, transparent)');
sub('rgba(59, 130, 246, 0.25)', 'color-mix(in srgb, var(--brand-primary, #3b82f6) 25%, transparent)');

// Re-protege las var() recién creadas por los color-mix para no anidarlas.
text = text.replace(/var\(--brand-[a-z]+,[^)]*\)/g, (m) => {
  defs.push(m);
  return `__VAR_PLACEHOLDER_${defs.length - 1}__`;
});

sub('#2563eb', 'var(--brand-primary, #2563eb)');
sub('#3b82f6', 'var(--brand-primary, #3b82f6)');
sub('#f97316', 'var(--brand-accent, #f97316)');

// 3) Restaura definiciones y var() protegidas.
text = text.replace(/__VAR_PLACEHOLDER_(\d+)__/g, (_, i) => defs[Number(i)]);

fs.writeFileSync(file, text);
console.log(`${file}: ${count} reemplazos de marca`);
