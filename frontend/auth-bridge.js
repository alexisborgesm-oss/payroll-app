(() => {
  const fallbackOrigins = new Set([
    "https://class-settings-1.vercel.app",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
  ]);
  let allowedOrigins = fallbackOrigins;
  let accessToken = null;
  let authConfigLoaded = false;
  let pendingMessage = null;

  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const sourceUrl = input instanceof Request ? input.url : String(input);
    const requestUrl = new URL(sourceUrl, window.location.href);
    const isPayrollApi = requestUrl.origin === window.location.origin
      && requestUrl.pathname !== "/"
      && requestUrl.pathname !== "/app-auth-config"
      && !requestUrl.pathname.startsWith("/app/");
    if (!isPayrollApi) return nativeFetch(input, init);

    const sourceHeaders = input instanceof Request ? input.headers : undefined;
    const headers = new Headers(init.headers || sourceHeaders || undefined);
    if (accessToken) headers.set("Authorization", "Bearer " + accessToken);
    else headers.delete("Authorization");
    return nativeFetch(input, { ...init, headers });
  };

  const applySessionMessage = (event) => {
    if (event.source !== window.parent || !allowedOrigins.has(event.origin)) return;
    const message = event.data;
    if (!message || message.type !== "CLASS_SETUP_PAYROLL_SESSION") return;
    accessToken = typeof message.accessToken === "string" && message.accessToken.length <= 10000
      ? message.accessToken
      : null;
    window.dispatchEvent(new CustomEvent("classSetupPayrollSession", {
      detail: { authenticated: Boolean(accessToken) },
    }));
  };

  window.addEventListener("message", (event) => {
    if (!authConfigLoaded) {
      pendingMessage = event;
      return;
    }
    applySessionMessage(event);
  });

  nativeFetch("/app-auth-config", { headers: { Accept: "application/json" } })
    .then((response) => response.ok ? response.json() : null)
    .then((config) => {
      if (Array.isArray(config?.allowed_parent_origins) && config.allowed_parent_origins.length) {
        allowedOrigins = new Set(config.allowed_parent_origins);
      }
    })
    .catch(() => {})
    .finally(() => {
      authConfigLoaded = true;
      if (pendingMessage) applySessionMessage(pendingMessage);
      pendingMessage = null;
    });
})();