
// Level 5.1: HTTP client with Timeout, Retry and Circuit Breaker

function createClient({
  baseURL,
  name,
  timeoutMs = 2000,
  failureThreshold = 3,
  resetTimeoutMs = 10000
}) {
  let failures = 0;
  let circuitState = 'CLOSED';
  let openedAt = 0;
  let halfOpenRequest = false;

  const sleep = (ms) =>
    new Promise(resolve => setTimeout(resolve, ms));

  function circuitError() {
    return Object.assign(
      new Error(`${name} circuit breaker is OPEN`),
      {
        status: 503,
        code: 'CIRCUIT_OPEN',
        upstream: name
      }
    );
  }

  function checkCircuit() {
    if (circuitState === 'OPEN') {
      if (Date.now() - openedAt < resetTimeoutMs) {
        throw circuitError();
      }

      // ทดลองเชื่อมต่ออีกครั้งหลังครบเวลา
      circuitState = 'HALF_OPEN';
      halfOpenRequest = false;
    }

    if (circuitState === 'HALF_OPEN') {
      // อนุญาตให้มีคำขอทดลองได้เพียง 1 ครั้ง
      if (halfOpenRequest) {
        throw circuitError();
      }

      halfOpenRequest = true;
    }
  }

  function recordSuccess() {
    failures = 0;
    circuitState = 'CLOSED';
    halfOpenRequest = false;
  }

  function recordFailure() {
    failures++;

    if (
      circuitState === 'HALF_OPEN' ||
      failures >= failureThreshold
    ) {
      circuitState = 'OPEN';
      openedAt = Date.now();
      halfOpenRequest = false;
    }
  }

  async function request(
    method,
    path,
    { body, headers = {}, retry = false } = {}
  ) {
    checkCircuit();

    // GET retry ได้โดยอัตโนมัติ
    // Method อื่นต้องระบุ retry: true เอง
    const shouldRetry = method === 'GET' || retry === true;
    const delays = [100, 200];

    let lastError;

    for (let attempt = 0; attempt <= (shouldRetry ? 2 : 0); attempt++) {
      try {
        const res = await fetch(baseURL + path, {
          method,
          headers: {
            'content-type': 'application/json',
            ...headers
          },
          body: body === undefined
            ? undefined
            : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs)
        });

        const data = await res.json().catch(() => null);

        if (res.status >= 500) {
          throw Object.assign(
            new Error(`${name} responded ${res.status}`),
            {
              status: 503,
              code: 'UPSTREAM_UNAVAILABLE',
              upstream: name
            }
          );
        }

        recordSuccess();

        return {
          status: res.status,
          data
        };

      } catch (err) {
        lastError = err;

        if (attempt < (shouldRetry ? 2 : 0)) {
          await sleep(delays[attempt]);
          continue;
        }
      }
    }

    recordFailure();

    throw Object.assign(
      new Error(`${name} unavailable: ${lastError.message}`),
      {
        status: 503,
        code: 'UPSTREAM_UNAVAILABLE',
        upstream: name
      }
    );
  }

  return {
    get: (path, opts) => request('GET', path, opts),

    post: (path, body, opts) =>
      request('POST', path, { ...opts, body }),

    delete: (path, opts) =>
      request('DELETE', path, opts)
  };
}

module.exports = { createClient };
