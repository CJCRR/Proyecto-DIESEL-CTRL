// One-off: convierte firebase-sync.js a carga perezosa del SDK de Firebase.
// Inserta el destructuring perezoso al inicio de cada función que use símbolos
// de Firebase y añade `await` a getEmpresaSubcollection/getFirebaseDb.
const fs = require('fs');

const file = 'public/js/firebase-sync.js';
let text = fs.readFileSync(file, 'utf8');

const LAZY = "    const { db, collection, addDoc, getDocs, updateDoc, doc, query, where, deleteDoc, setDoc } = await cargarFirebase();\n";

const funcs = [
    'upsertEmpresaFirebase',
    'upsertUsuarioFirebase',
    'deleteUsuarioFirebase',
    'upsertClienteFirebase',
    'obtenerClientesFirebase',
    'eliminarClienteFirebasePorCedula',
    'eliminarClienteFirebasePorId',
    'borrarColeccionFirebase',
    'upsertProductoFirebase',
    'obtenerProductosFirebase',
    'eliminarProductoFirebasePorCodigo',
    'enviarVentaAFirebase',
    'obtenerVentasDeFirebase',
];

for (const fn of funcs) {
    const re = new RegExp(`(async function ${fn}\\([^)]*\\) \\{\\r?\\n)`);
    if (!re.test(text)) {
        console.error(`NO encontrada: ${fn}`);
        continue;
    }
    // Evita doble inserción
    const after = text.split(re)[1] || '';
    if (after.startsWith(LAZY.trim())) continue;
    text = text.replace(re, `$1${LAZY}`);
}

// await para helpers que ahora son async
const before = text;
text = text.replace(/= getEmpresaSubcollection\(/g, '= await getEmpresaSubcollection(');
text = text.replace(/= await await getEmpresaSubcollection\(/g, '= await getEmpresaSubcollection(');
text = text.replace(/const dbRef = getFirebaseDb\(\);/g, 'const dbRef = await getFirebaseDb();');
text = text.replace(/const dbRef = await await getFirebaseDb\(\);/g, 'const dbRef = await getFirebaseDb();');

fs.writeFileSync(file, text);
console.log(`parcheadas ${funcs.length} funciones; awaits: ${text !== before ? 'sí' : 'sin cambios'}`);
