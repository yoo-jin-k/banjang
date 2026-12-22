import js from '@eslint/js'
import ts from 'typescript-eslint'
export default ts.config(
  { ignores: ['out/**', 'dist/**', 'coverage/**'] },
  js.configs.recommended,
  ...ts.configs.recommended,
)
