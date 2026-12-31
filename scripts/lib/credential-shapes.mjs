// The credential shapes of the provider tools for the code of src/lib, which may import scripts/lib only.
// The import is static, so a bundle carries redact.cjs and looks for no file at run time.
import redact from '../provider/lib/redact.cjs';

export const { maskCredentialShapesExceptBearer } = redact;
