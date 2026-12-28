import {
  JenkinsJob,
  JenkinsBuild,
  JenkinsArtifact,
  JenkinsCrumb,
  JenkinsParameterDefinition,
  JenkinsBuildChanges,
  DiagnoseBuildOptions,
  DiagnoseBuildResult,
  FailedStage,
  FailedStep,
  ErrorBlock,
  TestSummary,
  FailedTestCase,
  JenkinsNode,
  JenkinsNodeDetail,
  JenkinsView,
  JenkinsViewDetail,
  JenkinsSystemInfo,
  JenkinsPlugin,
} from "./types.js"
import { cleanStepLog, findErrorLines, findReportLinks } from "./error-lines.js"
import {
  artifactPath,
  buildRef,
  flowNodeId,
  nameSegments,
  pathSegment,
  queueId,
} from "./path-segments.js"

export { JenkinsInputError, BUILD_PERMALINKS } from "./path-segments.js"

const getFetch = () => globalThis.fetch as typeof fetch
const joinUrl = (base: string, path: string): string =>
  base.replace(/\/$/, "") + "/" + path.replace(/^\//, "")
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class HttpError extends Error {
  status: number
  body?: string
  constructor(status: number, message: string, body?: string) {
    super(message)
    this.status = status
    this.body = body
  }
}

// fetch reports a timeout as "This operation was aborted" and every connection
// problem as "fetch failed", with the reason tucked away in `cause`.
const causeCode = (e: unknown): string | undefined =>
  (e as { cause?: { code?: string } })?.cause?.code
const reasonOf = (e: unknown, timeout: number): string => {
  if ((e as Error)?.name === "AbortError")
    return `no answer within ${timeout} ms`
  const code = causeCode(e)
  return code ? `${(e as Error).message} (${code})` : (e as Error).message
}

// Failed polls in a row a follow puts up with before giving up.
const MAX_FAILED_POLLS = 8

// Asking again cannot help when Jenkins refuses the credentials or does not know
// the build. Anything else (no connection, timeout, 5xx, throttling) may pass.
const isFinal = (e: unknown): boolean => {
  const status = Number((e as { status?: number })?.status)
  return status >= 400 && status < 500 && status !== 408 && status !== 429
}

// Failures that happen before a request can leave the machine.
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])

// A job may be called "login" too, hence the lookbehind.
const LOGIN_PAGE =
  /(?<!\/job)\/(login|securityRealm|commenceLogin)(\/|$)/i

// Endpoints that only ever answer with JSON, whatever the response claims.
const JSON_ENDPOINT = /(^|\/)(api\/json|wfapi\/\w+)(\?|$)/

const isRedirect = (status: number) => status >= 300 && status < 400

interface InternalRequestOptions {
  method?: string
  headers?: Record<string, string>
  as?: "buffer"
  body?: any
}

// REST path for a (possibly nested) job: "folder/job" → "job/folder/job/job",
// encoding each segment. encodeURIComponent alone turns "/" into %2F, which
// breaks nested folder jobs; splitting on "/" and re-interleaving "job/" is the
// correct Jenkins path form.
//
// ⚠ EMPTY SEGMENTS ARE DROPPED, and that is not cosmetic. A stray leading,
// trailing or doubled slash used to survive into the URL as `job//job/...`,
// which Jenkins answers with a 404 — indistinguishable from the job genuinely
// not existing, so the caller goes looking for a deleted job rather than for
// the extra slash they typed. Job names arrive from config files, CLI arguments
// and API responses, so an untidy one is ordinary input rather than a
// programming error, and must not be able to look like an absence.
//
// `.` and `..` segments throw a JenkinsInputError: they cannot name a Jenkins
// item, and URL parsing would collapse them into a different path.
export const jobPath = (job: string): string =>
  "job/" + nameSegments(job).map(encodeURIComponent).join("/job/")

// Split a full item name into the folder that will hold it and its own name.
// createItem is posted to the parent folder, never to the item's own path.
const splitItemName = (fullName: string): { parent: string; name: string } => {
  const segments = nameSegments(fullName)
  if (segments.length === 0)
    throw new Error("Job name must be a non-empty Jenkins full name")
  const name = segments.pop() as string
  return { parent: segments.join("/"), name }
}

// Credentials over plain http:// travel in clear text on every request. The
// client still works (an internal Jenkins behind a trusted network is real),
// so this warns, once per process, through process.emitWarning so a consumer
// can listen for it or silence it. Loopback hosts are exempt: nothing leaves
// the machine.
let warnedInsecureTransport = false
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i
const warnIfInsecureTransport = (baseUrl: string, hasCredentials: boolean) => {
  if (warnedInsecureTransport || !hasCredentials) return
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return
  }
  if (url.protocol !== "http:" || LOOPBACK.test(url.hostname)) return
  warnedInsecureTransport = true
  process.emitWarning(
    `Jenkins credentials are sent over plain http:// to ${url.host}; use https:// so the token is not readable on the network.`,
    { code: "JENKINS_INSECURE_TRANSPORT" },
  )
}

export class JenkinsClient {
  baseUrl: string
  user: string
  token: string
  authHeader: string
  timeout: number
  retries: number
  retryDelay: number

  // ⚠ CREDENTIALS ARE OPTIONAL, AND AN ABSENT ONE MUST SEND NO HEADER AT ALL.
  // A Jenkins that allows anonymous read is a real configuration, and this used
  // to build the header unconditionally — so omitting the user and token still
  // sent a Basic credential, well formed and authenticating as nobody
  // (`Basic Og==`, or base64("undefined:undefined") from an untyped caller).
  // Depending on the server that is a 401 or an audit-log entry for a login
  // nobody attempted, and neither reads as "no credentials were configured".
  //
  // The fields stay typed `string` and default to `""` rather than becoming
  // optional: `client.user` is public, and widening it to `string | undefined`
  // would be a breaking change for consumers over a case they do not have.
  //
  // `auth.bearer` sends `Authorization: Bearer <token>` instead, for a Jenkins
  // behind an OIDC or token plugin, and wins over a user and token when both
  // are given, so a configuration naming both cannot quietly fall back to Basic.
  constructor(
    baseUrl: string,
    user = "",
    token = "",
    opts: {
      timeout?: number
      retries?: number
      retryDelay?: number
      auth?: { bearer: string }
    } = {},
  ) {
    this.baseUrl = baseUrl
    this.user = user
    this.token = token
    this.authHeader = opts.auth?.bearer
      ? `Bearer ${opts.auth.bearer}`
      : user && token
        ? "Basic " + Buffer.from(`${user}:${token}`).toString("base64")
        : ""
    warnIfInsecureTransport(baseUrl, !!this.authHeader)
    const timeout = opts.timeout ?? 15000
    const retries = opts.retries ?? 0
    this.timeout = Number.isFinite(timeout) && timeout > 0 ? timeout : 15000
    this.retries =
      Number.isFinite(retries) && retries >= 0 ? Math.min(retries, 9) : 0
    this.retryDelay = opts.retryDelay ?? 500 // backoff base ms
    this._resolvedPathCache = new Map()
  }

  private _resolvedPathCache: Map<string, string>

  // Spread rather than assigned, so no-credentials sends NO Authorization
  // header rather than an empty one. An empty `Authorization:` is not the same
  // request as none: some servers reject it outright and some log it, and
  // either way the wire stops matching what was configured.
  private get authHeaders(): Record<string, string> {
    return this.authHeader ? { Authorization: this.authHeader } : {}
  }

  private async _fetchWithTimeout(
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const controller = new AbortController()
    const id = setTimeout(() => controller.abort(), this.timeout)
    try {
      const res = await getFetch()(url, { ...init, signal: controller.signal })
      return res
    } finally {
      clearTimeout(id)
    }
  }

  // _fetchWithTimeout stops watching once the headers are in, so a body that
  // stalls halfway would be awaited for ever. The clock here restarts on every
  // chunk: a long log that keeps arriving is fine however long it takes.
  private async _readBody(res: Response): Promise<Buffer> {
    if (!res.body) return Buffer.from(await res.arrayBuffer())
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      let timer: NodeJS.Timeout | undefined
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new HttpError(
                0,
                `Request failed ${res.url}: no data received for ${this.timeout} ms`,
              ),
            ),
          this.timeout,
        )
      })
      try {
        const { done, value } = await Promise.race([reader.read(), stalled])
        if (done) return Buffer.concat(chunks)
        chunks.push(value)
      } catch (e) {
        void reader.cancel().catch(() => {})
        throw e
      } finally {
        clearTimeout(timer)
      }
    }
  }

  private async _readText(res: Response): Promise<string> {
    return res.body
      ? new TextDecoder().decode(await this._readBody(res))
      : res.text()
  }

  // A proxy or sign-in page can answer 200 in Jenkins' place. Handed on as text
  // it has no jobs, builds or stages, and reads as an empty answer.
  private async _readJson(res: Response, url: string): Promise<any> {
    const text = res.body ? await this._readText(res) : undefined
    let value: unknown
    try {
      value = text === undefined ? await res.json() : JSON.parse(text)
    } catch {
      // Reported below, without the body: it may be anyone's page.
    }
    if (value && typeof value === "object") return value
    const type = res.headers.get("content-type") || "no content type"
    throw new HttpError(
      res.status,
      `Not a Jenkins answer: ${url} returned HTTP ${res.status} without valid JSON (${type}). Check the Jenkins URL, and whether a proxy or sign-in page answers in its place.`,
    )
  }

  private _shouldRetry(
    res: Response | undefined,
    err: unknown,
    attempt: number,
  ): boolean {
    if (attempt >= this.retries) return false
    if (err) return true // network / abort
    if (!res) return true
    if (res.status >= 500) return true
    return false
  }

  private _request(
    path: string,
    opts: InternalRequestOptions & { as: "buffer" },
  ): Promise<Buffer>
  private _request<T = any>(
    path: string,
    opts?: InternalRequestOptions,
  ): Promise<T>
  private async _request(
    path: string,
    opts: InternalRequestOptions = {},
  ): Promise<any> {
    const url = joinUrl(this.baseUrl, path)
    let attempt = 0
    while (true) {
      // retry loop
      let res: Response | undefined
      let err: unknown
      try {
        const { as, ...forward } = opts
        res = await this._fetchWithTimeout(url, {
          headers: { ...this.authHeaders, ...(opts.headers || {}) },
          method: opts.method,
          body: opts.body,
          ...forward,
        })
      } catch (e) {
        err = e
      }
      if (!err && res && res.ok) {
        const ct = res.headers.get("content-type") || ""
        this._refuseLoginPage(res, ct)
        if (opts.as === "buffer") return this._readBody(res)
        if (ct.includes("application/json") || JSON_ENDPOINT.test(path))
          return this._readJson(res, url)
        return this._readText(res)
      }
      if (this._shouldRetry(res, err, attempt)) {
        await sleep(this.retryDelay * (attempt + 1))
        attempt++
        continue
      }
      if (err) {
        throw new HttpError(
          res?.status || 0,
          `Request failed ${url}: ${reasonOf(err, this.timeout)}`,
        )
      }
      const body = res ? (await this._readText(res)).slice(0, 300) : ""
      throw new HttpError(
        res?.status || 0,
        `HTTP ${res?.status} ${res?.statusText}: ${body}`,
        body,
      )
    }
  }

  // An expired session or a single sign-on proxy answers an API call with a
  // redirect to a login page, which fetch follows to a healthy-looking 200.
  private _refuseLoginPage(res: Response, contentType: string): void {
    if (!res.redirected || !res.url) return
    const landed = new URL(res.url)
    const elsewhere = landed.origin !== new URL(this.baseUrl).origin
    if (
      LOGIN_PAGE.test(landed.pathname) ||
      (elsewhere && contentType.includes("text/html"))
    )
      throw new HttpError(
        401,
        `Redirected to a login page (${landed.origin}${landed.pathname})`,
      )
  }

  // ⚠ A CRUMB BELONGS TO THE WEB SESSION IT WAS ISSUED IN. Jenkins binds it to
  // the session cookie set on the crumbIssuer response, so a write must carry
  // that cookie alongside the crumb or it is refused with 403 — reads keep
  // working, which made the client look healthy while every trigger failed.
  // API-token Basic auth is exempt from the check; bearer setups usually are
  // not. The crumb and cookie are kept together, and _write re-issues both
  // once when Jenkins expires the session (a 403 on a crumbed write).
  private _crumb: JenkinsCrumb | null = null
  private _cookie = ""

  private async _getCrumb(): Promise<JenkinsCrumb | null> {
    if (this._crumb) return this._crumb
    try {
      const url = joinUrl(this.baseUrl, "crumbIssuer/api/json")
      const res = await this._fetchWithTimeout(url, {
        headers: { ...this.authHeaders },
      })
      if (!res.ok) return null
      const headers = res.headers as Headers & { getSetCookie?: () => string[] }
      const setCookies =
        typeof headers.getSetCookie === "function"
          ? headers.getSetCookie()
          : [headers.get("set-cookie")].filter((c): c is string => !!c)
      const c = (await this._readJson(res, url)) as JenkinsCrumb
      if (!c || typeof c !== "object" || !(c.crumb || c.crumbRequestField))
        return null
      this._cookie = setCookies.map((s) => s.split(";")[0].trim()).join("; ")
      this._crumb = c
      return c
    } catch {
      return null
    }
  }

  // Every mutating request: crumb and session cookie attached, one re-issue
  // and retry when a crumbed write comes back 403. Resolves with the response
  // whatever its status; callers classify it.
  //
  // ⚠ REDIRECTS ARE NOT FOLLOWED. fetch turns a redirected POST into a GET, so a
  // bounce to a login page came back as a 200 and read as "done" when nothing
  // was. Jenkins' own redirects (stop sends one to the build page) stay on this
  // host and mean success; anything else throws. Scheme and port are left out
  // on purpose: behind a proxy that ends TLS, Jenkins calls itself http://, on
  // whatever port it listens to. A redirect to the very path asked for is the
  // proxy speaking, before Jenkins was reached.
  private async _write(url: string, init: RequestInit = {}): Promise<Response> {
    const res = await this._send(url, init)
    if (init.redirect) return res
    if (await this._isPage(res))
      throw new HttpError(
        res.status,
        `Jenkins did not confirm: ${url} answered with a web page. Check whether it was done before sending it again.`,
      )
    if (!isRedirect(res.status)) return res
    const location = res.headers.get("location")
    const asked = new URL(url)
    const target = location ? new URL(location, asked) : undefined
    const to = target ? `${target.origin}${target.pathname}` : "nowhere"
    const toLogin = !!target && LOGIN_PAGE.test(target.pathname)
    const path = (u: URL) => u.pathname.replace(/\/+$/, "")
    if (toLogin || (target && path(target) === path(asked)))
      throw new HttpError(
        toLogin ? 401 : res.status,
        `Nothing was done: ${url} redirected to ${to}. Check the Jenkins URL and that you are signed in.`,
      )
    if (target?.hostname !== asked.hostname)
      throw new HttpError(
        res.status,
        `Jenkins did not confirm: ${url} redirected to ${to}. Check whether it was done before sending it again.`,
      )
    return res
  }

  // Jenkins confirms a write with a redirect, a Location or an empty body, never
  // with a page: that is a form it wants filled in, or a proxy in its place.
  private async _isPage(res: Response): Promise<boolean> {
    if (!res.ok || res.headers.get("location")) return false
    if (!(res.headers.get("content-type") || "").includes("text/html"))
      return false
    return (await this._readText(res)).trim() !== ""
  }

  private async _send(url: string, init: RequestInit): Promise<Response> {
    const send = async (crumb: JenkinsCrumb | null) => {
      const headers: Record<string, string> = {
        ...this.authHeaders,
        ...((init.headers as Record<string, string>) || {}),
      }
      if (crumb?.crumb && crumb.crumbRequestField)
        headers[crumb.crumbRequestField] = crumb.crumb
      if (crumb && this._cookie) headers.Cookie = this._cookie
      try {
        return await this._fetchWithTimeout(url, {
          redirect: "manual",
          ...init,
          method: "POST",
          headers,
        })
      } catch (e) {
        const unsure = !NEVER_SENT.has(causeCode(e) ?? "")
        throw new HttpError(
          0,
          `Request failed ${url}: ${reasonOf(e, this.timeout)}` +
            (unsure
              ? ". Jenkins may still have acted on it: check before sending it again."
              : ""),
        )
      }
    }
    const crumb = await this._getCrumb()
    const res = await send(crumb)
    if (res.status !== 403 || !crumb) return res
    this._crumb = null
    this._cookie = ""
    return send(await this._getCrumb())
  }

  // ⚠ WRITES NEVER RETRY. _request retries 5xx when `retries` is set, which is
  // safe for reads and wrong for a POST: a createItem that timed out may have
  // landed, and a second attempt then fails on a job that now exists. The one
  // exception is _write's crumb re-issue: a 403 was refused, so nothing landed.
  // Throws HttpError on 4xx/5xx so _requestWithPathResolution can still re-route a 404.
  private async _post(
    path: string,
    opts: {
      body?: string
      contentType?: string
      redirect?: RequestRedirect
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {}
    if (opts.contentType) headers["Content-Type"] = opts.contentType
    const url = joinUrl(this.baseUrl, path)
    const res = await this._write(url, {
      headers,
      body: opts.body,
      ...(opts.redirect ? { redirect: opts.redirect } : {}),
    })
    if (res.status >= 400) {
      const body = (await this._readText(res)).slice(0, 300)
      throw new HttpError(
        res.status,
        `HTTP ${res.status} ${res.statusText}: ${body}`,
        body,
      )
    }
    return res
  }

  /**
   * Try a request with the plain jobPath. On 404, resolve the true path by
   * walking the job hierarchy and checking _class at each level. Cache the
   * resolved path so subsequent calls go straight there.
   */
  private async _requestWithPathResolution<T>(
    job: string,
    suffix: string,
    requestFn: (path: string) => Promise<T>,
  ): Promise<T> {
    const cached = this._resolvedPathCache.get(job)
    if (cached) return requestFn(cached + suffix)

    const plainPath = jobPath(job) + suffix
    try {
      return await requestFn(plainPath)
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) throw err
    }

    // Walk the path to find the real structure
    const resolvedPath = await this._resolveMultibranchPath(job)
    if (resolvedPath !== plainPath) {
      this._resolvedPathCache.set(job, resolvedPath)
      return requestFn(resolvedPath + suffix)
    }

    // Resolution found nothing different; surface original 404
    throw new HttpError(
      404,
      `HTTP 404 Not Found: ${joinUrl(this.baseUrl, plainPath)}`,
    )
  }

  /**
   * The REST path for a job ("job/org/job/repo/job/feature%2Fx"), with the
   * slashes of a multibranch branch name kept inside one segment.
   *
   * For callers building their own requests with `tree()`: `jobPath()` is
   * right for every job outside a multibranch project and costs nothing, so try
   * it first and call this on its 404. It walks the hierarchy, one request per
   * segment, and the answer is cached for the life of the client.
   *
   * @example
   * const path = await client.resolveJobPath("repo/feature/x")
   * await client.tree(`${path}/api/json`, "builds[number,result]{0,5}")
   */
  async resolveJobPath(job: string): Promise<string> {
    const cached = this._resolvedPathCache.get(job)
    if (cached) return cached
    const resolved = await this._resolveMultibranchPath(job)
    if (resolved !== jobPath(job)) this._resolvedPathCache.set(job, resolved)
    return resolved
  }

  /**
   * Walk the job path segment by segment, fetching _class at each level.
   * When a WorkflowMultiBranchProject is found, all remaining segments form
   * the branch name (joined with "/" and encoded once).
   * When an OrganizationFolder is found, the next segment is the repo
   * (a multibranch project), and segments after that form the branch.
   */
  private async _resolveMultibranchPath(job: string): Promise<string> {
    const segments = nameSegments(job)
    if (segments.length === 0) return jobPath(job)

    let pathSoFar = ""
    let multibranchIndex = -1
    let orgFolderIndex = -1

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]
      const encoded = encodeURIComponent(segment)
      pathSoFar = pathSoFar ? `${pathSoFar}/job/${encoded}` : `job/${encoded}`

      // Fetch _class at this level
      let klass: string | undefined
      try {
        const data = await this._request<{ _class?: string }>(
          `${pathSoFar}/api/json?tree=_class`,
        )
        klass = data?._class
      } catch {
        // If we can't fetch _class, assume plain path is correct
        continue
      }

      if (!klass) continue

      if (klass.includes("WorkflowMultiBranchProject")) {
        multibranchIndex = i
        break
      }
      if (klass.includes("OrganizationFolder")) {
        orgFolderIndex = i
        // Continue walking; the repo (next level) should be the multibranch project
      }
    }

    // Reconstruct the correct path
    if (multibranchIndex >= 0) {
      // Segments 0..multibranchIndex are folders/project; the rest is the branch name
      const prefixSegments = segments.slice(0, multibranchIndex + 1)
      const branchSegments = segments.slice(multibranchIndex + 1)
      if (branchSegments.length === 0) return jobPath(job) // No branch segment; plain path is fine

      const prefixPath = prefixSegments.map(encodeURIComponent).join("/job/")
      const branchName = branchSegments.join("/")
      const branchEncoded = encodeURIComponent(branchName)
      return `job/${prefixPath}/job/${branchEncoded}`
    }

    if (orgFolderIndex >= 0 && orgFolderIndex + 1 < segments.length) {
      // Organization folder -> repo (multibranch) -> branch
      // The repo is at orgFolderIndex + 1; branch is everything after
      const prefixSegments = segments.slice(0, orgFolderIndex + 2) // org + repo
      const branchSegments = segments.slice(orgFolderIndex + 2)
      if (branchSegments.length === 0) return jobPath(job)

      const prefixPath = prefixSegments.map(encodeURIComponent).join("/job/")
      const branchName = branchSegments.join("/")
      const branchEncoded = encodeURIComponent(branchName)
      return `job/${prefixPath}/job/${branchEncoded}`
    }

    // No multibranch/org folder detected; plain path is correct
    return jobPath(job)
  }

  /**
   * Any Jenkins remote-access endpoint, with a `tree` filter you choose.
   *
   * `listJobs()` and friends fetch a fixed `tree`, which is right for the CLI
   * and wrong for anything that needs a field they did not think to ask for —
   * `healthReport`, `_class`, or `lastBuild[actions[causes[*]]]`, which is the
   * only way to learn what actually triggered a build. Without this, a consumer
   * has to hand-roll a second HTTP client beside this one and re-implement
   * auth, retry and crumb handling to reach one extra field.
   *
   * ⚠ `path` is a Jenkins API path, not a job name — pass `api/json` for the
   * instance, or build a nested one with `jobPath()`. Folders nest in the URL
   * (`/job/org/job/repo/job/branch`), so encoding a slashed name as one segment
   * returns a 404 that reads exactly like a job that does not exist.
   *
   * @example
   * await client.tree("api/json", "jobs[name,_class,lastBuild[result]]")
   * await client.tree(`${jobPath("org/repo/main")}/api/json`, "builds[number,result]{0,10}")
   */
  async tree<T = any>(path: string, tree?: string): Promise<T> {
    const sep = path.includes("?") ? "&" : "?"
    const suffix = tree ? `${sep}tree=${encodeURIComponent(tree)}` : ""
    return this._request<T>(`${path}${suffix}`)
  }

  async getJob(job: string): Promise<JenkinsJob> {
    return this._requestWithPathResolution(job, "/api/json?depth=1", (path) =>
      this._request<JenkinsJob>(path),
    )
  }

  async getBuild(job: string, buildNumber?: number): Promise<JenkinsBuild> {
    if (!buildNumber) {
      const jobInfo = await this.getJob(job)
      const number = jobInfo.lastBuild?.number
      if (!number) throw new Error("No lastBuild found")
      buildNumber = number
    }
    return this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/api/json`,
      (path) => this._request<JenkinsBuild>(path),
    )
  }

  async getConsoleText(job: string, buildNumber?: number): Promise<string> {
    if (!buildNumber) {
      const jobInfo = await this.getJob(job)
      const number = jobInfo.lastBuild?.number
      if (!number) throw new Error("No lastBuild found")
      buildNumber = number
    }
    return this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/consoleText`,
      (path) => this._request<string>(path),
    )
  }

  /**
   * Stream a build's console until the log is complete and the build is over.
   *
   * The build is settled once, before the first poll: a permalink such as
   * "lastBuild" would otherwise start pointing at a newer build midway, and its
   * log be read from the old one's offset.
   *
   * Once the log has started, a poll that fails is tried again, and `onRetry` is
   * told; 8 failures in a row, or a refusal that cannot pass, end the follow.
   */
  async streamConsole(
    job: string,
    buildNumber: number | undefined,
    onChunk: (chunk: string) => void,
    intervalMs = 3000,
    opts: {
      signal?: AbortSignal
      onRetry?: (failedInARow: number, error: Error) => void
    } = {},
  ): Promise<void> {
    if (!buildNumber) {
      const jobInfo = await this.getJob(job)
      const number = jobInfo.lastBuild?.number
      if (!number) throw new Error("No lastBuild found")
      buildNumber = number
    } else if (!/^\d+$/.test(buildRef(buildNumber))) {
      buildNumber = (await this.getBuild(job, buildNumber)).number
    }

    const ref = buildRef(buildNumber)
    const resolvedPath = await this._getResolvedJobPath(job)
    // One decoder for the whole log: a poll can end halfway through a character.
    const decoder = new TextDecoder()
    let start = 0
    let started = false
    let failed = 0
    const signal = opts.signal
    const isAborted = () =>
      signal && (signal.aborted || (signal as any).reason?.aborted)
    let finished = false
    while (!finished) {
      if (isAborted()) break
      const urlPath = `${resolvedPath}/${ref}/logText/progressiveText?start=${start}`
      const url = joinUrl(this.baseUrl, urlPath)
      let bytes: Buffer | undefined
      let failure: Error | undefined
      try {
        const res = await this._fetchLog(url)
        bytes = res.body
          ? await this._readBody(res)
          : Buffer.from(await res.text())
        // Without the header, counting what arrived beats starting over.
        const size = parseInt(res.headers.get("x-text-size") ?? "", 10)
        start = Number.isNaN(size) ? start + bytes.length : size
        started = true
        if (res.headers.get("x-more-data") !== "true") {
          const build = await this.getBuild(job, buildNumber)
          finished = build.building !== true
        }
      } catch (e) {
        failure = e as Error
      }
      if (isAborted()) break
      const text = bytes ? decoder.decode(bytes, { stream: true }) : ""
      if (text) onChunk(text)

      if (failure) {
        failed++
        if (!started || isFinal(failure)) throw failure
        if (failed >= MAX_FAILED_POLLS)
          throw new HttpError(
            (failure as HttpError).status ?? 0,
            `Stopped following after ${failed} failed attempts in a row (${failure.message}). The build may still be running.`,
          )
        opts.onRetry?.(failed, failure)
      } else failed = 0
      if (!finished) await sleep(intervalMs)
    }
    const rest = decoder.decode()
    if (rest && !isAborted()) onChunk(rest)
  }

  private async _fetchLog(url: string): Promise<Response> {
    let res: Response
    try {
      res = await this._fetchWithTimeout(url, {
        headers: { ...this.authHeaders },
      })
    } catch (e) {
      throw new HttpError(
        0,
        `Request failed ${url}: ${reasonOf(e, this.timeout)}`,
      )
    }
    if (!res.ok)
      throw new HttpError(res.status, `HTTP ${res.status} streaming logs`)
    this._refuseLoginPage(res, res.headers.get("content-type") || "")
    return res
  }

  /**
   * Get the resolved job path (with multibranch handling), caching the result.
   * Used by methods that build URLs directly with joinUrl instead of _request.
   */
  private async _getResolvedJobPath(job: string): Promise<string> {
    const plainPath = jobPath(job)
    const cached = this._resolvedPathCache.get(job)
    if (cached) return cached
    if (!job.includes("/")) return plainPath

    try {
      await this._request(`${plainPath}/api/json?tree=_class`)
      return plainPath
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) return plainPath
    }

    try {
      const resolved = await this._resolveMultibranchPath(job)
      this._resolvedPathCache.set(job, resolved)
      return resolved
    } catch {
      this._resolvedPathCache.set(job, plainPath)
      return plainPath
    }
  }

  async triggerBuild(
    job: string,
  ): Promise<{ queued: true; location: string | null }> {
    const resolvedPath = await this._getResolvedJobPath(job)
    const url = joinUrl(this.baseUrl, `${resolvedPath}/build`)
    return this._queued(await this._write(url), "Trigger failed")
  }

  // The location is the queue item's; a redirect's points at the job page.
  private _queued(
    res: Response,
    failure: string,
  ): { queued: true; location: string | null } {
    if ([200, 201, 202].includes(res.status))
      return { queued: true, location: res.headers.get("location") }
    if (isRedirect(res.status)) return { queued: true, location: null }
    throw new HttpError(
      res.status,
      `${failure}: ${res.status} ${res.statusText}`,
    )
  }

  // A list is sent as one field per value, as a browser sends ticked boxes: the
  // Extended Choice plugin reads them that way. Core parameter types refuse a
  // repeated field, so pass a list only for a parameter that takes several.
  // An empty list is sent as one empty field: with no field at all, Jenkins
  // would fall back to the parameter's default.
  async triggerBuildWithParameters(
    job: string,
    params: Record<string, string | readonly string[]> = {},
  ): Promise<{ queued: true; location: string | null }> {
    const headers = { "Content-Type": "application/x-www-form-urlencoded" }
    const body = new URLSearchParams()
    for (const [name, value] of Object.entries(params)) {
      const values = typeof value === "string" ? [value] : value
      for (const item of values.length ? values : [""]) body.append(name, item)
    }
    const resolvedPath = await this._getResolvedJobPath(job)
    const url = joinUrl(this.baseUrl, `${resolvedPath}/buildWithParameters`)
    const res = await this._write(url, { headers, body: body.toString() })
    return this._queued(res, "Parameterized trigger failed")
  }

  // Some Jenkins parameter types (for example JDKParameterDefinition) fail on
  // /buildWithParameters with a NullPointerException in ParametersAction.isSafeParameter
  // (e.g. on Jenkins 2.479.3), whereas the classic /build endpoint accepts them
  // inside the form's `json` payload without requiring config.xml read permission.
  async triggerBuildWithJsonParameters(
    job: string,
    params: Record<
      string,
      string | readonly string[] | Record<string, unknown>
    > = {},
  ): Promise<{ queued: true; location: string | null }> {
    const entries = Object.entries(params)
    if (entries.length === 0) {
      throw new Error("params must not be empty for triggerBuildWithJsonParameters")
    }
    const headers = { "Content-Type": "application/x-www-form-urlencoded" }
    const body = new URLSearchParams()
    body.set(
      "json",
      JSON.stringify({
        parameter: entries.map(([name, value]) =>
          value !== null && typeof value === "object" && !Array.isArray(value)
            ? { name, ...value }
            : { name, value },
        ),
      }),
    )
    const resolvedPath = await this._getResolvedJobPath(job)
    const url = joinUrl(this.baseUrl, `${resolvedPath}/build`)
    const res = await this._write(url, { headers, body: body.toString() })
    return this._queued(res, "JSON parameterized trigger failed")
  }

  async stopBuild(
    job: string,
    buildNumber: number,
  ): Promise<{ stopped: true }> {
    const ref = buildRef(buildNumber)
    const resolvedPath = await this._getResolvedJobPath(job)
    const url = joinUrl(this.baseUrl, `${resolvedPath}/${ref}/stop`)
    const res = await this._write(url)
    if (![200, 201, 202].includes(res.status) && !isRedirect(res.status))
      throw new HttpError(
        res.status,
        `Stop failed: ${res.status} ${res.statusText}`,
      )
    return { stopped: true }
  }

  async getQueue(): Promise<any> {
    // Domain typing optional for now
    return this._request<any>("queue/api/json")
  }

  async cancelQueueItem(id: number | string): Promise<{ cancelled: true }> {
    const url = joinUrl(this.baseUrl, `queue/cancelItem?id=${queueId(id)}`)
    const res = await this._write(url)
    // Jenkins answers a cancelled item with 204, older versions with a redirect.
    if (![200, 201, 202, 204].includes(res.status) && !isRedirect(res.status))
      throw new HttpError(
        res.status,
        `Cancel queue failed: ${res.status} ${res.statusText}`,
      )
    return { cancelled: true }
  }

  async getTestReport(job: string, buildNumber: number): Promise<any> {
    // refine later
    return this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/testReport/api/json`,
      (path) => this._request<any>(path),
    )
  }

  // buildNumber omitted => resolve Jenkins' `lastBuild` permalink server-side,
  // so `stages <job>` targets the latest build (matching getBuild/getBuildChanges).
  async getPipelineStages(
    job: string,
    buildNumber?: number | string,
  ): Promise<any> {
    const ref = buildNumber ?? "lastBuild"
    return this._requestWithPathResolution(
      job,
      `/${buildRef(ref)}/wfapi/describe`,
      (path) => this._request<any>(path),
    )
  }

  // The steps inside a single pipeline stage node (from the stage `id` returned
  // by getPipelineStages) → { stageFlowNodes: [{ id, name, status, ... }] }.
  async getStageSteps(
    job: string,
    buildNumber: number | string,
    nodeId: string,
  ): Promise<any> {
    return this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/execution/node/${flowNodeId(nodeId, "stage node id")}/wfapi/describe`,
      (path) => this._request<any>(path),
    )
  }

  // A single step's log text. The wfapi log endpoint wraps it in { text } and
  // returns Jenkins' HTML-annotated console (<a href=…> links, entities), so we
  // strip tags and decode entities down to plain text.
  async getStepLog(
    job: string,
    buildNumber: number | string,
    stepId: string,
  ): Promise<string> {
    const r = await this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/execution/node/${flowNodeId(stepId, "step id")}/wfapi/log`,
      (path) => this._request<any>(path),
    )
    const raw = (r && r.text) || ""
    return raw
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&")
  }

  // Build parameter definitions — so a caller knows what to pass to `build --param`.
  async getJobParameters(job: string): Promise<JenkinsParameterDefinition[]> {
    const data = await this._requestWithPathResolution(
      job,
      "/api/json?tree=property[parameterDefinitions[name,type,description,choices,defaultParameterValue[value]]]",
      (path) => this._request<any>(path),
    )
    const defs = (data?.property || []).flatMap(
      (p: any) => p.parameterDefinitions || [],
    )
    return defs.map((d: any) => ({
      name: d.name,
      type: d.type,
      description: d.description || undefined,
      defaultValue: d.defaultParameterValue?.value,
      choices: d.choices || undefined,
    }))
  }

  // Trigger cause, culprits, and SCM commits for a build — the core triage info.
  async getBuildChanges(
    job: string,
    buildNumber?: number,
  ): Promise<JenkinsBuildChanges> {
    if (!buildNumber) {
      const jobInfo = await this.getJob(job)
      const number = jobInfo.lastBuild?.number
      if (!number) throw new Error("No lastBuild found")
      buildNumber = number
    }
    const tree =
      "number,actions[causes[shortDescription]],changeSets[items[commitId,msg,date,author[fullName]]],culprits[fullName]"
    const data = await this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/api/json?tree=${tree}`,
      (path) => this._request<any>(path),
    )
    const causes = (data.actions || [])
      .flatMap((a: any) => a.causes || [])
      .map((c: any) => c.shortDescription)
      .filter(Boolean)
    const culprits = (data.culprits || [])
      .map((c: any) => c.fullName)
      .filter(Boolean)
    const commits = (data.changeSets || [])
      .flatMap((cs: any) => cs.items || [])
      .map((it: any) => ({
        id: it.commitId,
        author: it.author?.fullName,
        msg: it.msg,
        date: it.date,
      }))
    return { number: data.number ?? buildNumber, causes, culprits, commits }
  }

  /**
   * A job's recent builds with their details. A build that cannot be read is left
   * out and `onFailure` is told; when none can be read, the first error is thrown,
   * since an empty list would say the job has no builds.
   */
  async listBuilds(
    job: string,
    limit = 10,
    opts: { onFailure?: (buildNumber: number, error: Error) => void } = {},
  ): Promise<JenkinsBuild[]> {
    const jobInfo = await this.getJob(job)
    const recent = (jobInfo.builds || []).slice(0, limit)
    // Fetch build details concurrently (was a serial await-loop → N round-trips
    // in series on every job switch / auto-refresh). Order and skip-on-failure
    // are preserved.
    const settled = await Promise.allSettled(
      recent.map((ref) => this.getBuild(job, ref.number)),
    )
    const builds = settled.flatMap((s) =>
      s.status === "fulfilled" ? [s.value] : [],
    )
    settled.forEach((s, i) => {
      if (s.status === "fulfilled") return
      if (!builds.length) throw s.reason
      opts.onFailure?.(recent[i].number, s.reason)
    })
    return builds
  }

  async getArtifacts(
    job: string,
    buildNumber?: number,
  ): Promise<{ build: JenkinsBuild; artifacts: JenkinsArtifact[] }> {
    const build = await this.getBuild(job, buildNumber)
    return { build, artifacts: build.artifacts || [] }
  }

  async downloadArtifact(
    job: string,
    buildNumber: number,
    relativePath: string,
  ): Promise<Buffer> {
    return this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/artifact/${artifactPath(relativePath)}`,
      (path) => this._request(path, { as: "buffer" }),
    )
  }

  async getSpecificJobs(jobNames: string[]): Promise<JenkinsJob[]> {
    const results: JenkinsJob[] = []
    for (const jobName of jobNames) {
      try {
        const job = await this.getJob(jobName)
        if (!job.fullName) job.fullName = jobName
        results.push(job)
      } catch (error) {
        // Add detailed error information based on the error type
        let errorMessage = `Failed to load job '${jobName}'`

        if (error.status === 404) {
          errorMessage = `Job '${jobName}' not found`
        } else if (error.status === 403) {
          errorMessage = `Access denied to job '${jobName}'`
        } else if (error.status === 401) {
          errorMessage = `Authentication required for job '${jobName}'`
        } else if (error.status >= 500) {
          errorMessage = `Server error loading job '${jobName}'`
        } else if (error.message) {
          errorMessage = `${jobName}: ${error.message}`
        }

        results.push({
          name: jobName,
          fullName: jobName,
          url: `${this.baseUrl}/job/${encodeURIComponent(jobName)}/`,
          color: "disabled",
          error: errorMessage,
        } as JenkinsJob)
      }
    }
    return results
  }

  // Fetch the top-level job list. A failure here means Jenkins is unreachable
  // (bad URL/credentials, server down, or — most often — off the VPN), so we
  // rethrow with a hint rather than letting callers swallow it into an empty
  // result. Distinct from per-folder crawl errors, which callers tolerate.
  private async _fetchRoot(): Promise<{ jobs?: JenkinsJob[] }> {
    try {
      return await this._request<{ jobs?: JenkinsJob[] }>(
        `api/json?tree=jobs[name,url,color]`,
      )
    } catch (e) {
      // Something did answer, and the message already says what.
      if (e instanceof HttpError && e.status === 200) throw e
      throw new Error(
        `Cannot reach Jenkins at ${this.baseUrl}: ${(e as Error).message}. ` +
          `Check the server URL and that you're connected (VPN?).`,
      )
    }
  }

  // List only the top-level jobs (a single request). This is the fast,
  // predictable default for "list the jobs" — folders appear as entries you
  // can drill into, rather than triggering a full recursive tree walk.
  async listJobs(): Promise<JenkinsJob[]> {
    const root = await this._fetchRoot()
    for (const j of root.jobs || []) if (!j.fullName) j.fullName = j.name || ""
    return root.jobs || []
  }

  // `onFailure` is told of every folder that could not be read, and whose jobs
  // are therefore missing from the result.
  async searchJobs(
    query: string,
    limit = 50,
    opts: { onFailure?: (folder: string, error: Error) => void } = {},
  ): Promise<JenkinsJob[]> {
    // New BFS recursive traversal without artificial depth restriction.
    // If limit === 0 treat as unlimited (subject to safety cap) to support large instances.
    const safetyCap = 5000 // Prevent pathological traversal from overwhelming UI.
    const effectiveLimit = limit === 0 ? safetyCap : limit

    // Root fetch is the reachability probe: if it fails, every folder crawl
    // below is doomed too, so surface the error instead of returning an empty
    // list that reads as "no matches" (masking e.g. an unreachable server /
    // missing VPN). Inner folder failures stay forgiving further down.
    const root = await this._fetchRoot()

    const queue: Array<{ job: JenkinsJob; path: string[] }> = []
    const results: JenkinsJob[] = []

    const enqueueChildren = (parent: JenkinsJob, path: string[]) => {
      if (!parent.jobs) return
      for (const child of parent.jobs) {
        const name = child.name || ""
        const fullParts = [...path, name]
        if (!child.fullName)
          child.fullName = fullParts.filter(Boolean).join("/")
        queue.push({ job: child, path: fullParts })
      }
    }

    // Prime queue with first level
    for (const j of root.jobs || []) {
      const name = j.name || ""
      if (!j.fullName) j.fullName = name
      queue.push({ job: j, path: [name] })
    }

    const qLower = query.toLowerCase()

    while (queue.length > 0 && results.length < effectiveLimit) {
      const { job, path } = queue.shift()!
      // If job might be a folder we attempt to fetch its children lazily.
      // Heuristic: folder jobs often have color undefined and need another API call to list nested jobs.
      // We call API only if we haven't already populated jobs array.
      if (job.jobs === undefined) {
        try {
          const data = await this._request<JenkinsJob>(
            `${jobPath(path.join("/"))}/api/json?tree=name,url,color,jobs[name,url,color]`,
          )
          if (data && data.jobs) {
            job.jobs = data.jobs
            enqueueChildren(job, path)
          }
        } catch (e) {
          opts.onFailure?.(path.join("/"), e as Error)
        }
      } else if (Array.isArray(job.jobs) && job.jobs.length > 0) {
        enqueueChildren(job, path)
      }

      const fullName = job.fullName || job.name || ""
      if (!qLower || fullName.toLowerCase().includes(qLower)) {
        results.push(job)
      }
    }

    return results.slice(0, effectiveLimit)
  }

  // Incremental full traversal with progress callback; returns full list (bounded by safety cap) once done.
  async searchJobsIncremental(
    query: string,
    opts: {
      limit?: number
      onBatch?: (
        jobs: JenkinsJob[],
        stats: { processed: number; queued: number; total: number },
      ) => void
      onFailure?: (folder: string, error: Error) => void
      concurrency?: number
    } = {},
  ): Promise<JenkinsJob[]> {
    const limit = opts.limit ?? 0 // 0 = unlimited
    const safetyCap = 5000
    const effectiveLimit = limit === 0 ? safetyCap : limit
    const concurrency = Math.min(Math.max(opts.concurrency ?? 5, 1), 10)

    const root = await this._fetchRoot()

    const queue: Array<{ job: JenkinsJob; path: string[] }> = []
    const results: JenkinsJob[] = []

    for (const j of root.jobs || []) {
      const name = j.name || ""
      if (!j.fullName) j.fullName = name
      queue.push({ job: j, path: [name] })
    }

    const qLower = query.toLowerCase()
    let active = 0
    let processed = 0

    const maybeEmit = () => {
      if (opts.onBatch)
        opts.onBatch(results.slice(), {
          processed,
          queued: queue.length,
          total: results.length,
        })
    }

    return await new Promise<JenkinsJob[]>((resolve) => {
      const pump = () => {
        if (results.length >= effectiveLimit)
          return resolve(results.slice(0, effectiveLimit))
        if (queue.length === 0 && active === 0)
          return resolve(results.slice(0, effectiveLimit))
        while (
          active < concurrency &&
          queue.length > 0 &&
          results.length < effectiveLimit
        ) {
          const { job, path } = queue.shift()!
          active++
          ;(async () => {
            try {
              if (job.jobs === undefined) {
                try {
                  const data = await this._request<JenkinsJob>(
                    `${jobPath(path.join("/"))}/api/json?tree=name,url,color,jobs[name,url,color]`,
                  )
                  if (data && data.jobs) {
                    job.jobs = data.jobs
                    for (const child of job.jobs) {
                      const cname = child.name || ""
                      const fullParts = [...path, cname]
                      if (!child.fullName)
                        child.fullName = fullParts.filter(Boolean).join("/")
                      queue.push({ job: child, path: fullParts })
                    }
                  }
                } catch (e) {
                  opts.onFailure?.(path.join("/"), e as Error)
                }
              } else if (Array.isArray(job.jobs) && job.jobs.length) {
                for (const child of job.jobs) {
                  const cname = child.name || ""
                  const fullParts = [...path, cname]
                  if (!child.fullName)
                    child.fullName = fullParts.filter(Boolean).join("/")
                  queue.push({ job: child, path: fullParts })
                }
              }
              const fullName = job.fullName || job.name || ""
              if (!qLower || fullName.toLowerCase().includes(qLower)) {
                results.push(job)
              }
            } finally {
              processed++
              active--
              maybeEmit()
              // Throttle UI churn slightly
              setTimeout(pump, 0)
            }
          })()
        }
      }
      maybeEmit()
      pump()
    })
  }

  /**
   * Diagnose a build failure: collect failed pipeline stages, their failing
   * steps with log tails, test failures, and actionable hints.
   *
   * @param job - Job name (supports nested/multibranch paths)
   * @param build - Build number, or "lastBuild", or omitted for latest
   * @param opts - Options for log tailing and test limits
   * @returns Structured diagnosis with failed stages, tests, and hints
   */
  async diagnoseBuild(
    job: string,
    build?: number | string,
    opts: DiagnoseBuildOptions = {},
  ): Promise<DiagnoseBuildResult> {
    const { lines = 80, maxBytes = 16384, maxTests = 10, errorPatterns } = opts

    // A string ("lastBuild", "lastFailedBuild") is a Jenkins permalink and
    // goes straight into the URL; omitted means the latest build.
    const buildInfo = await this.getBuild(job, build as number | undefined)
    const buildNumber = buildInfo.number
    const result = buildInfo.result ?? null
    const url =
      buildInfo.url ??
      joinUrl(
        this.baseUrl,
        `${await this._getResolvedJobPath(job)}/${buildRef(buildNumber)}/`,
      )

    const hints: string[] = []
    let failedStages: FailedStage[] = []
    let tests: TestSummary | null = null

    // Try to get pipeline stages (wfapi/describe)
    let stagesData: any
    try {
      stagesData = await this.getPipelineStages(job, buildNumber)
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        hints.push("no pipeline stages (not a Pipeline job)")
        stagesData = null
      } else {
        throw err
      }
    }

    if (stagesData && stagesData.stages) {
      // Walk ALL stages, not relying on order (parallel branches flatten)
      for (const stage of stagesData.stages) {
        const stageStatus = stage.status || ""
        if (stageStatus !== "FAILED" && stageStatus !== "UNSTABLE") continue

        // Get steps for this stage
        let stepsData: any
        try {
          stepsData = await this.getStageSteps(job, buildNumber, stage.id)
        } catch {
          // If we can't get steps, record stage with empty steps
          failedStages.push({
            name: stage.name || stage.id,
            status: stageStatus,
            steps: [],
          })
          continue
        }

        const stepNodes = stepsData.stageFlowNodes || []
        if (stepNodes.length === 0) {
          failedStages.push({
            name: stage.name || stage.id,
            status: stageStatus,
            steps: [],
          })
          continue
        }

        // Find first FAILED step, fall back to last step
        let failedStep = stepNodes.find((s: any) => s.status === "FAILED")
        if (!failedStep) failedStep = stepNodes[stepNodes.length - 1]

        // Fetch log tail for the failing step
        let logTail = ""
        let errorLines: ErrorBlock[] | null = null
        let logLineCount: number | null = null
        let reportLinks: string[] | null = null
        try {
          const fullLog = cleanStepLog(
            await this.getStepLog(job, buildNumber, failedStep.id),
          )
          const logLines = fullLog.split("\n")
          logLineCount = logLines.length
          errorLines = findErrorLines(fullLog, { patterns: errorPatterns })
          reportLinks = findReportLinks(fullLog)
          const tailLines = logLines.slice(-lines).join("\n")
          // Cap at maxBytes (UTF-8), keeping the END
          const encoder = new TextEncoder()
          const encoded = encoder.encode(tailLines)
          if (encoded.length > maxBytes) {
            // Find the byte boundary at maxBytes, then decode from there
            const decoder = new TextDecoder()
            // We need to keep the END, so slice from (length - maxBytes)
            const startByte = encoded.length - maxBytes
            logTail = decoder.decode(encoded.slice(startByte))
          } else {
            logTail = tailLines
          }
        } catch {
          logTail = "(log unavailable)"
        }

        failedStages.push({
          name: stage.name || stage.id,
          status: stageStatus,
          steps: [
            {
              name: failedStep.name || failedStep.id,
              status: failedStep.status || "UNKNOWN",
              logTail,
              errorLines,
              logLineCount,
              reportLinks,
            },
          ],
        })
      }

      if (failedStages.length === 0 && result === "FAILURE") {
        hints.push("no failing stage found; build result is FAILURE")
      }
    } else if (!stagesData) {
      // Non-pipeline job, hints already added
    } else {
      hints.push("no stages data returned")
    }

    // Check if build is still running
    if (buildInfo.building === true) {
      hints.push("build still running")
    }

    // Fetch test report
    try {
      const testReport = await this.getTestReport(job, buildNumber)
      if (testReport && testReport.suites) {
        const failedCases: FailedTestCase[] = []
        let totalFailed = 0
        let totalTests = 0

        for (const suite of testReport.suites) {
          for (const tc of suite.cases || []) {
            totalTests++
            const tcStatus = tc.status || ""
            if (tcStatus === "FAILED" || tcStatus === "REGRESSION") {
              totalFailed++
              if (failedCases.length < maxTests) {
                const errorDetails = tc.errorDetails || null
                const stackTrace = tc.errorStackTrace || null
                let stackHead: string | null = null
                if (stackTrace) {
                  const lines = stackTrace.split("\n")
                  stackHead = lines.slice(0, 5).join("\n")
                }
                failedCases.push({
                  name: `${tc.className}.${tc.name}`,
                  error: errorDetails,
                  stackHead,
                })
              }
            }
          }
        }

        // If failCount is present, prefer it
        if (typeof testReport.failCount === "number") {
          totalFailed = testReport.failCount
        }
        if (typeof testReport.totalCount === "number") {
          totalTests = testReport.totalCount
        } else if (
          typeof testReport.failCount === "number" &&
          typeof testReport.passCount === "number" &&
          typeof testReport.skipCount === "number"
        ) {
          totalTests =
            testReport.failCount + testReport.passCount + testReport.skipCount
        }

        tests = {
          failed: totalFailed,
          total: totalTests,
          first: failedCases,
        }
      }
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        tests = null
      } else {
        // The stages and logs already collected are worth more than the report.
        hints.push(`test report unavailable (${(err as Error).message})`)
      }
    }

    return {
      job,
      build: buildNumber,
      result,
      url,
      failedStages,
      tests,
      hints,
    }
  }

  // ── Job lifecycle ──────────────────────────────────────────────────────────

  async getJobConfig(
    job: string,
  ): Promise<{ jobName: string; config: string }> {
    const config = await this._requestWithPathResolution(
      job,
      "/config.xml",
      (path) => this._request<string>(path),
    )
    return { jobName: job, config: String(config) }
  }

  async createJob(
    job: string,
    configXml: string,
  ): Promise<{ jobName: string; created: true }> {
    const { parent, name } = splitItemName(job)
    const suffix = `/createItem?name=${encodeURIComponent(name)}`
    const post = (path: string) =>
      this._post(path, { body: configXml, contentType: "application/xml" })
    if (parent) await this._requestWithPathResolution(parent, suffix, post)
    else await post(suffix)
    return { jobName: job, created: true }
  }

  // `from` carries a leading slash on purpose: Jenkins resolves it relative to
  // the new item's parent folder otherwise, so a copy across folders silently
  // finds the wrong source, or none. The slash forces lookup from the root.
  async copyJob(
    fromName: string,
    newName: string,
  ): Promise<{ fromName: string; newName: string; copied: true }> {
    const source = nameSegments(fromName).join("/")
    if (!source)
      throw new Error("Job name must be a non-empty Jenkins full name")
    const { parent, name } = splitItemName(newName)
    const suffix =
      `/createItem?name=${encodeURIComponent(name)}` +
      `&mode=copy&from=${encodeURIComponent(`/${source}`)}`
    const post = (path: string) => this._post(path)
    if (parent) await this._requestWithPathResolution(parent, suffix, post)
    else await post(suffix)
    return { fromName, newName, copied: true }
  }

  async updateJobConfig(
    job: string,
    configXml: string,
  ): Promise<{ jobName: string; updated: true }> {
    await this._requestWithPathResolution(job, "/config.xml", (path) =>
      this._post(path, { body: configXml, contentType: "application/xml" }),
    )
    return { jobName: job, updated: true }
  }

  // confirmRename is the POST endpoint behind the rename form; `rename` alone
  // is the GET page, which a POST renders with a 200 and renames nothing.
  async renameJob(
    job: string,
    newName: string,
  ): Promise<{ oldName: string; newName: string; renamed: true }> {
    await this._requestWithPathResolution(
      job,
      `/confirmRename?newName=${encodeURIComponent(newName)}`,
      (path) => this._post(path),
    )
    this._resolvedPathCache.delete(job)
    return { oldName: job, newName, renamed: true }
  }

  async deleteJob(job: string): Promise<{ jobName: string; deleted: true }> {
    await this._requestWithPathResolution(job, "/doDelete", (path) =>
      this._post(path),
    )
    this._resolvedPathCache.delete(job)
    return { jobName: job, deleted: true }
  }

  async enableJob(job: string): Promise<{ jobName: string; enabled: true }> {
    await this._requestWithPathResolution(job, "/enable", (path) =>
      this._post(path),
    )
    return { jobName: job, enabled: true }
  }

  async disableJob(job: string): Promise<{ jobName: string; disabled: true }> {
    await this._requestWithPathResolution(job, "/disable", (path) =>
      this._post(path),
    )
    return { jobName: job, disabled: true }
  }

  // ── Builds ─────────────────────────────────────────────────────────────────

  async deleteBuild(
    job: string,
    buildNumber: number,
  ): Promise<{ jobName: string; buildNumber: number; deleted: true }> {
    await this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/doDelete`,
      (path) => this._post(path),
    )
    return { jobName: job, buildNumber, deleted: true }
  }

  // ⚠ TWO ENDPOINTS, AND BOTH ANSWER WITH A REDIRECT. Jenkins' ReplayAction
  // has `rebuild`, which re-runs the original scripts and ignores any form
  // field, and `run`, which reads a Stapler form: `mainScript` inside the
  // `json` parameter, plus one field per loaded script (omitted here, so each
  // keeps its original). Both schedule the build and send a 302 to the job
  // page, never a queue Location. The redirect is still not followed, because
  // a followed authentication bounce reads as a 200; a 3xx pointing at a login
  // page is that bounce and fails. Success reports the build number the job
  // was about to use, read just before the POST, as the likely new build.
  async replayBuild(
    job: string,
    buildNumber: number,
    mainScript?: string,
  ): Promise<{
    jobName: string
    buildNumber: number
    replayed: true
    expectedBuildNumber?: number
    jobUrl?: string
    queueUrl?: string
  }> {
    buildRef(buildNumber) // refuse a bad build before any request goes out
    const expectedBuildNumber = await this._requestWithPathResolution(
      job,
      "/api/json?tree=nextBuildNumber",
      (path) => this._request<{ nextBuildNumber?: number }>(path),
    )
      .then((d) => d?.nextBuildNumber)
      .catch(() => undefined)

    let postUrl = ""
    const res = await this._requestWithPathResolution(
      job,
      `/${buildRef(buildNumber)}/replay/${mainScript === undefined ? "rebuild" : "run"}`,
      (path) => {
        postUrl = joinUrl(this.baseUrl, path)
        return this._post(
          path,
          mainScript === undefined
            ? { redirect: "manual" }
            : {
                redirect: "manual",
                contentType: "application/x-www-form-urlencoded",
                body: new URLSearchParams({
                  mainScript,
                  json: JSON.stringify({ mainScript }),
                }).toString(),
              },
        )
      },
    )

    const location = res.headers.get("location")
    if (res.type === "opaqueredirect")
      throw new Error("Replay failed: redirect could not be inspected")
    if (res.status >= 300) {
      if (!location)
        throw new Error(`Replay failed: HTTP ${res.status} without a Location`)
      const target = new URL(location, postUrl).toString()
      if (/\/(login|securityRealm|commenceLogin)\b/i.test(target))
        throw new Error(
          `Replay failed: HTTP ${res.status} redirects to ${target}, an authentication page`,
        )
      return {
        jobName: job,
        buildNumber,
        replayed: true,
        ...(expectedBuildNumber ? { expectedBuildNumber } : {}),
        jobUrl: target,
      }
    }
    if (!location)
      throw new Error(
        `Replay returned HTTP ${res.status} without a queue Location header`,
      )
    return {
      jobName: job,
      buildNumber,
      replayed: true,
      ...(expectedBuildNumber ? { expectedBuildNumber } : {}),
      queueUrl: location,
    }
  }

  // ── Nodes ──────────────────────────────────────────────────────────────────

  async listNodes(): Promise<JenkinsNode[]> {
    const data = await this._request<any>("computer/api/json?depth=1")
    return (data?.computer || []).map((node: any) => {
      const numExecutors = node.numExecutors || 0
      const executors = Array.isArray(node.executors) ? node.executors : null
      return {
        name: node.displayName || "",
        offline: node.offline || false,
        idle: node.idle || false,
        numExecutors,
        busyExecutors: executors
          ? executors.filter((e: any) => e && e.idle === false).length
          : node.idle
            ? 0
            : numExecutors,
        temporarilyOffline: node.temporarilyOffline || false,
        offlineCauseReason: node.offlineCauseReason || "",
      }
    })
  }

  async getNode(nodeName: string): Promise<JenkinsNodeDetail> {
    const data = await this._request<any>(
      `computer/${pathSegment(nodeName, "node name")}/api/json?depth=1`,
    )
    return {
      name: data.displayName || nodeName,
      offline: data.offline || false,
      temporarilyOffline: data.temporarilyOffline || false,
      offlineCauseReason: data.offlineCauseReason || "",
      idle: data.idle || false,
      numExecutors: data.numExecutors || 0,
      assignedLabels: (data.assignedLabels || []).map((l: any) => l.name),
      monitorData: data.monitorData || {},
    }
  }

  async toggleNodeOffline(
    nodeName: string,
    offlineMessage = "",
  ): Promise<{ nodeName: string; toggledOffline: true }> {
    await this._post(
      `computer/${pathSegment(nodeName, "node name")}/toggleOffline?offlineMessage=${encodeURIComponent(offlineMessage)}`,
    )
    return { nodeName, toggledOffline: true }
  }

  // ── Views ──────────────────────────────────────────────────────────────────

  async listViews(): Promise<JenkinsView[]> {
    const data = await this.tree<any>(
      "api/json",
      "views[name,url,jobs[name,url]]",
    )
    if (!Array.isArray(data?.views)) return []
    return data.views.map((v: any) => ({
      name: v.name || "",
      url: v.url || "",
      jobs: (v.jobs || []).map((j: any) => ({ name: j.name, url: j.url })),
    }))
  }

  async getView(viewName: string): Promise<JenkinsViewDetail> {
    const data = await this._request<any>(
      `view/${pathSegment(viewName, "view name")}/api/json`,
    )
    return {
      name: data.name || viewName,
      url: data.url || "",
      description: data.description || "",
      jobs: (data.jobs || []).map((j: any) => ({
        name: j.name,
        url: j.url,
        color: j.color,
      })),
    }
  }

  // ── System ─────────────────────────────────────────────────────────────────

  async getSystemInfo(): Promise<JenkinsSystemInfo> {
    const data = await this.tree<any>(
      "api/json",
      "nodeDescription,nodeName,numExecutors,mode,quietingDown,useCrumbs,useSecurity",
    )
    return {
      nodeDescription: data.nodeDescription || "",
      nodeName: data.nodeName || "",
      numExecutors: data.numExecutors || 0,
      mode: data.mode || "",
      quietingDown: data.quietingDown || false,
      useCrumbs: data.useCrumbs || false,
      useSecurity: data.useSecurity || false,
    }
  }

  // Jenkins reports its version only in the X-Jenkins response header.
  async getVersion(): Promise<{ version: string }> {
    const url = joinUrl(this.baseUrl, "api/json")
    let res: Response
    try {
      res = await this._fetchWithTimeout(url, {
        method: "HEAD",
        headers: { ...this.authHeaders },
      })
    } catch (e) {
      throw new HttpError(0, `Request failed ${url}: ${(e as Error).message}`)
    }
    if (!res.ok)
      throw new HttpError(res.status, `HTTP ${res.status} ${res.statusText}`)
    return { version: res.headers.get("x-jenkins") || "unknown" }
  }

  async getPlugins(): Promise<JenkinsPlugin[]> {
    const data = await this.tree<any>(
      "pluginManager/api/json",
      "plugins[shortName,longName,version,enabled,active,hasUpdate]",
    )
    return (data?.plugins || []).map((p: any) => ({
      shortName: p.shortName || "",
      longName: p.longName || "",
      version: p.version || "",
      enabled: p.enabled || false,
      active: p.active || false,
      hasUpdate: p.hasUpdate || false,
    }))
  }

  async quietDown(reason = ""): Promise<{ quietingDown: true }> {
    await this._post(
      reason ? `quietDown?reason=${encodeURIComponent(reason)}` : "quietDown",
    )
    return { quietingDown: true }
  }

  async cancelQuietDown(): Promise<{ quietingDown: false }> {
    await this._post("cancelQuietDown")
    return { quietingDown: false }
  }

  async safeRestart(): Promise<{ restarting: true }> {
    await this._post("safeRestart")
    return { restarting: true }
  }
}
