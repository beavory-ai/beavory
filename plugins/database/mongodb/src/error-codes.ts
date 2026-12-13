/** MongoDB server error codes this backend handles. */
export const MONGO_ERROR_CODE = {
  NAMESPACE_EXISTS: 48,
  DUPLICATE_KEY: 11000,
} as const;
