/*!
 * Chatterbox browser error capture.
 *
 *   <script src="https://YOUR-CHATTERBOX/sdk/browser.js"
 *     data-key="chbxpk_..." data-release="1.4.2"></script>
 *
 * Load it early in <head> (errors thrown before it loads are missed).
 * Then, optionally:
 *   Chatterbox.captureError(err, { data: { orderId }, fingerprint: ["checkout"] })
 *   Chatterbox.captureMessage("Payment form gave up", { level: "warn" })
 *   Chatterbox.setRelease("1.4.3")
 *   Chatterbox.init({ key, release, endpoint, beforeSend(event) { return event } })
 *
 * Plain ES5 and no dependencies, so it runs anywhere without a build step.
 */
(function (w, d) {
	"use strict";
	if (w.Chatterbox && w.Chatterbox.__loaded) return;

	var MAX_PER_PAGE = 30; // events sent per page load, at most
	var MAX_REPEATS = 3; // copies of one error per page load
	var BATCH = 5; // events per request (sendBeacon caps bodies at ~64 KB)
	var FLUSH_MS = 1000; // wait this long to batch errors that come together

	var script = d.currentScript;
	var scriptOrigin = "";
	try {
		scriptOrigin = script && script.src ? new URL(script.src).origin : "";
	} catch (_) {}

	var cfg = null;
	var queue = [];
	var timer = null;
	var sent = 0;
	var seen = {};
	var installed = false;

	function cut(s, n) {
		s = s == null ? "" : String(s);
		return s.length > n ? s.slice(0, n) + "…" : s;
	}

	function describe(value) {
		if (typeof value === "string") return value;
		try {
			return JSON.stringify(value);
		} catch (_) {
			return String(value);
		}
	}

	/** Anything thrown → { type, message, stack }. People throw strings too. */
	function toError(thrown) {
		if (thrown && typeof thrown === "object" && ("stack" in thrown || "message" in thrown)) {
			return {
				type: thrown.name || "Error",
				message: cut(thrown.message, 2000),
				stack: cut(thrown.stack, 8000),
			};
		}
		return { type: "Error", message: cut(describe(thrown), 2000) };
	}

	function send(events) {
		if (!cfg || !events.length) return;
		var body = JSON.stringify({ events: events });
		// text/plain avoids the CORS preflight and is what sendBeacon sends.
		var hidden = d.visibilityState === "hidden";
		if (hidden && navigator.sendBeacon) {
			if (navigator.sendBeacon(cfg.url, new Blob([body], { type: "text/plain" }))) return;
		}
		if (w.fetch) {
			w.fetch(cfg.url, {
				method: "POST",
				body: body,
				headers: { "Content-Type": "text/plain" },
				keepalive: true, // survive navigation
				credentials: "omit",
				mode: "cors",
			}).catch(function () {}); // never let reporting cause an error
		}
	}

	function flush() {
		clearTimeout(timer);
		timer = null;
		while (queue.length) send(queue.splice(0, BATCH));
	}

	function enqueue(event) {
		if (!cfg) return;
		if (sent >= MAX_PER_PAGE) return;
		// The same error firing in a loop (a render loop, a setInterval) is
		// one bug: send a few copies, not thousands.
		var sig = [event.type, event.message, (event.stack || "").split("\n")[1]].join("|");
		seen[sig] = (seen[sig] || 0) + 1;
		if (seen[sig] > MAX_REPEATS) return;
		if (cfg.beforeSend) {
			try {
				event = cfg.beforeSend(event);
			} catch (_) {}
			if (!event) return;
		}
		sent++;
		queue.push(event);
		if (queue.length >= BATCH) flush();
		else if (!timer) timer = setTimeout(flush, FLUSH_MS);
	}

	function build(err, opts) {
		opts = opts || {};
		return {
			level: opts.level || "error",
			type: err.type,
			message: err.message,
			stack: err.stack,
			key: opts.key,
			url: w.location ? w.location.href : undefined,
			release: opts.release || (cfg && cfg.release) || undefined,
			fingerprint: opts.fingerprint,
			data: opts.data,
		};
	}

	function onError(e) {
		// Failed <img>/<script> loads fire plain Events here, not ErrorEvents.
		if (!e || !e.message) return;
		// Errors from scripts on another origin are reduced to "Script error."
		// with no details (unless served with CORS); nothing useful to send.
		if (!e.error && /^Script error\.?$/.test(e.message)) return;
		var err = e.error
			? toError(e.error)
			: {
					type: "Error",
					message: cut(e.message, 2000),
					// Fake one frame from what the event knows, so grouping has a file.
					stack: e.filename ? "Error\n    at " + e.filename + ":" + e.lineno + ":" + e.colno : undefined,
			  };
		enqueue(build(err));
	}

	function onRejection(e) {
		var reason = e && e.reason;
		var err = toError(reason);
		if (!(reason instanceof Error)) err.type = "UnhandledRejection";
		enqueue(build(err));
	}

	function install() {
		if (installed) return;
		installed = true;
		w.addEventListener("error", onError);
		w.addEventListener("unhandledrejection", onRejection);
		// Send what's waiting before the page goes away.
		d.addEventListener("visibilitychange", function () {
			if (d.visibilityState === "hidden") flush();
		});
		w.addEventListener("pagehide", flush);
	}

	var api = {
		__loaded: true,
		init: function (opts) {
			if (!opts || !opts.key) {
				if (w.console) console.warn("[chatterbox] init() needs a browser key (chbxpk_…)");
				return;
			}
			var base = (opts.endpoint || scriptOrigin).replace(/\/$/, "");
			cfg = {
				url: base + "/api/browser/" + encodeURIComponent(opts.key) + "/events",
				release: opts.release,
				beforeSend: opts.beforeSend,
			};
			install();
		},
		captureError: function (err, opts) {
			enqueue(build(toError(err), opts));
		},
		captureMessage: function (message, opts) {
			opts = opts || {};
			enqueue(build({ message: cut(message, 2000) }, { level: opts.level || "info", key: opts.key, data: opts.data, fingerprint: opts.fingerprint }));
		},
		setRelease: function (release) {
			if (cfg) cfg.release = release;
		},
		flush: flush,
	};
	w.Chatterbox = api;

	// <script data-key="…"> starts capturing without any code.
	if (script && script.getAttribute("data-key")) {
		api.init({
			key: script.getAttribute("data-key"),
			release: script.getAttribute("data-release") || undefined,
			endpoint: script.getAttribute("data-endpoint") || undefined,
		});
	}
})(window, document);
