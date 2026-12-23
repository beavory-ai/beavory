/** MongoDB server error codes this backend handles. */
export const MONGO_ERROR_CODE = {
  NAMESPACE_EXISTS: 48,
  INDEX_ALREADY_EXISTS: 68,
  INDEX_OPTIONS_CONFLICT: 85,
  INDEX_KEY_SPECS_CONFLICT: 86,
  DUPLICATE_KEY: 11000,
} as const;
