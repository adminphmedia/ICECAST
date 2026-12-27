export type FieldError = { path: string; code: string; message: string }

export class ApiError extends Error {
  status: number
  code: string
  fields?: FieldError[]
  constructor(status: number, code: string, message = code, fields?: FieldError[]) {
    super(message)
    this.status = status
    this.code = code
    this.fields = fields
  }
}

export const notFound = () => new ApiError(404, 'not_found', 'Not found')
export const forbidden = () => new ApiError(403, 'forbidden', 'Forbidden')
export const conflict = (path: string, message: string) => new ApiError(409, 'conflict', message, [{ path, code: 'conflict', message }])
export const invalid = (path: string, code: string, message: string) => new ApiError(400, 'validation_failed', message, [{ path, code, message }])
