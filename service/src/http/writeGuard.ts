/**
 * State-changing routes that a signed-in browser calls. Only our own pages may call them: the
 * session cookie is SameSite=Strict, and this check also stops a form post from a sibling site.
 */
export function isSameOrigin(request: Request, publicBaseUrl: string) {
  return request.headers.get("origin") === publicBaseUrl;
}
