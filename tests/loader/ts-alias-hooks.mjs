import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');

const stubs = new Map([
  [
    'react',
    'export default {}; export const useState = () => [null, () => {}]; export const useRef = () => ({ current: null }); export const useEffect = () => {}; export const useSyncExternalStore = (_s, _g, gs) => (typeof gs === "function" ? gs() : false);',
  ],
  [
    'react/jsx-runtime',
    'export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol("Fragment");',
  ],
  ['next/image', 'export default function Image() { return null; }'],
  ['next/link', 'export default function Link() { return null; }'],
  ['next/headers', 'export const cookies = async () => ({ getAll: () => [], set: () => {} });'],
  ['next/cache', 'export const revalidatePath = () => {};'],
  ['next/navigation', 'export const useRouter = () => ({ push: () => {} });'],
  [
    'lucide-react',
    'const Icon = () => null; export const Sparkles = Icon; export const ShoppingBag = Icon; export const X = Icon; export const Maximize2 = Icon; export const Minimize2 = Icon; export const Send = Icon; export const Plus = Icon; export const Check = Icon; export const ChevronRight = Icon; export const ArrowRight = Icon; export const ShoppingCart = Icon;',
  ],
  ['@/hooks/use-toast', 'export const useToast = () => ({ toast: () => {} });'],
  [
    '@/lib/supabase',
    'export const isSupabaseConfigured = true; export const supabase = {}; export const getBrowserSupabaseClient = () => ({});',
  ],
]);

export async function resolve(specifier, context, nextResolve) {
  if (stubs.has(specifier)) {
    return {
      shortCircuit: true,
      url: `stub://${encodeURIComponent(specifier)}`,
    };
  }
  if (specifier.startsWith('@/')) {
    const rel = specifier.slice(2);
    const candidates = [
      path.join(repoRoot, 'src', `${rel}.ts`),
      path.join(repoRoot, 'src', `${rel}.tsx`),
      path.join(repoRoot, 'src', rel, 'index.ts'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return {
          shortCircuit: true,
          url: pathToFileURL(candidate).href,
        };
      }
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith('stub://')) {
    const key = decodeURIComponent(url.slice('stub://'.length));
    return {
      shortCircuit: true,
      format: 'module',
      source: stubs.get(key) || '',
    };
  }
  if (
    url.startsWith('file://') &&
    (url.endsWith('.ts') || url.endsWith('.tsx') || url.endsWith('.mts'))
  ) {
    const filePath = fileURLToPath(url);
    const sourceText = fs.readFileSync(filePath, 'utf8');
    const result = ts.transpileModule(sourceText, {
      fileName: filePath,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });
    return {
      shortCircuit: true,
      format: 'module',
      source: result.outputText,
    };
  }
  return nextLoad(url, context);
}
