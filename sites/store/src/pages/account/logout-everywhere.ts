/**
 * POST /account/logout-everywhere — end every session of this customer
 * (issue #827), including the one in this browser.
 *
 * The plugin revokes by customer, resolved from the session token, so copied
 * cookies from other browsers stop working too. This endpoint then clears the
 * cookie and goes home. The cookie is cleared EVEN IF the revoke could not be
 * dispatched: the customer asked to be signed out, and that much is always in
 * our power.
 */
import { ACCOUNT_LOGOUT_EVERYWHERE_ROUTE, type AccountLogoutResult } from "@urumi.ai/otta-plugin";
import type { APIRoute } from "astro";
import { clearSessionCookie, currentSessionToken } from "../../lib/account.js";
import { routeDispatcher } from "../../lib/cart-actions.js";
import { dispatchOttaRoute, isBusyResult } from "../../lib/otta-api.js";

export const POST: APIRoute = async (context) => {
	// CSRF: src/middleware.ts has already refused a cross-site POST (ADR-0006),
	// so a forged form cannot sign a customer out of every device.
	const sessionToken = currentSessionToken(context.cookies);
	if (sessionToken !== undefined) {
		const result = await dispatchOttaRoute<AccountLogoutResult>(
			routeDispatcher(context),
			ACCOUNT_LOGOUT_EVERYWHERE_ROUTE,
			{ sessionToken },
			context.url,
		);
		if (result === null || isBusyResult(result)) {
			console.error(
				"[site-staging] logout-everywhere: the sessions could not be revoked server-side",
			);
		}
	}
	clearSessionCookie(context.cookies);
	return context.redirect("/?signed-out=1", 303);
};
