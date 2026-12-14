# Setting up a PDI for servicenow-mcp

This walks through a fresh personal developer instance from developer.servicenow.com to a working `.env`. Budget about twenty minutes, most of it spent waiting for the instance to wake up.

A word on menus. ServiceNow moves things between releases, and the OAuth screens have moved more than most. The steps below were checked against the Australia and Brazil docs (late 2026). If your instance is on something older, or a menu isn't where this says, check your release in the instance (the user menu, then About) and use the matching docs version. The underlying records haven't changed much; only the screens in front of them have.

## 1. Wake the instance

Log in at developer.servicenow.com and open your instance. If it's been idle it will be hibernating, and the wake-up takes a few minutes. While it's asleep, API calls either time out or come back as an HTML login page, which is the source of most "it worked yesterday" reports.

Log in to the instance itself as `admin`. Everything below needs admin.

## 2. Create the integration user

You can do this step and the next with [scripts/pdi-setup.js](../scripts/pdi-setup.js) instead (paste it into System Definition > Scripts - Background). By hand:

1. Go to User Administration > Users and click New.
2. User ID: `mcp.agent`. First name `MCP`, last name `Agent` or whatever amuses you.
3. Tick **Web service access only**. The account can call APIs but can't log in to the UI, so a leaked password is less useful to whoever has it.
4. Leave **Internal Integration User** unticked unless you know you want it; it changes how some licensing and session behaviour work and isn't needed here.
5. Save, then use **Set Password** to set a long random password. You only need it if you test with basic auth in step 7, but an account without a password is a strange thing to leave lying around.
6. In the Roles related list, click Edit and add `itil`. Only `itil`. Not `admin`, not `rest_api_explorer`, not "just for now".

`itil` can read and update incidents, read changes, read most of the CMDB and read knowledge. That's exactly what the tools need, and ACLs will stop anything else.

## 3. Turn on the client credentials grant

ServiceNow ships with the OAuth client credentials grant switched off. The switch is a system property.

1. In the filter navigator, type `sys_properties.list` and press Enter.
2. Search for `glide.oauth.inbound.client.credential.grant_type.enabled`.
3. If it exists, set Value to `true`. If it doesn't, click New and create it: Name as above, Type `true | false`, Value `true`. Make sure the application scope is **Global** when you create it.

If you skip this, the token endpoint answers with `access_denied` or `server_error` and nothing in the response says why. The system log sometimes does.

## 4. Create the OAuth client

This is the step that varies most by release. Do it in the UI rather than a script, so the secret is shown to you once on screen instead of ending up in a script log.

### Current releases: Machine Identity Console

1. Go to All > Machine Identity Console > Inbound integrations.
2. Click **New integration** and choose **OAuth - Client credential grant**.
3. Fill in Name (`servicenow-mcp`) and Provider name, which is mandatory. Leave Client ID as generated. Let it generate the Client Secret, or paste a long random one.
4. Auth scope: you can leave this empty, or create a scope and limit it to the Table API and the other APIs this server uses (`/api/now/table`, `/api/now/stats`, `/api/now/cmdb`, `/api/sn_chg_rest`, `/api/sn_km_api`). A scope is a nice extra lock, but get it working without one first.
5. Leave **Enforce token restriction** unticked unless you've also defined REST API access policies; with it on and no policies, every call fails.
6. Save.

Now map the client to `mcp.agent`. The client credentials grant issues tokens that act as the client's **OAuth Application User**, and if that field is empty, token requests fail. Depending on the release, the field is either on the integration form or only on the underlying OAuth entity record. If you don't see it:

1. Open System OAuth > Application Registry and find the record you just created.
2. If **OAuth Application User** isn't on the form, use the form's context menu (or the more-options icon) and pick Configure > Form Design (or Form Layout), then add the field.
3. Set it to `mcp.agent` and save.

### Older releases: Application Registry

1. Go to System OAuth > Application Registry and click New.
2. Pick **Create an OAuth API endpoint for external clients**.
3. Name it, leave Client ID as generated, and set or generate a Client Secret.
4. Add the **OAuth Application User** field to the form if it isn't there (see above) and set it to `mcp.agent`.
5. Save. On some versions the grant type is a field on this form; if it is, make sure Client Credentials is allowed.

Either way, copy the Client ID and Client Secret now. The secret is shown in a password field you can reveal; on newer releases it may only be shown at creation.

## 5. Fill in .env

```bash
cp .env.example .env
```

```
SN_INSTANCE_URL=https://dev12345.service-now.com
SN_AUTH_MODE=oauth
SN_CLIENT_ID=<the client id>
SN_CLIENT_SECRET=<the client secret>
```

No trailing slash on the URL. `.env` is in `.gitignore`; keep it that way.

## 6. Smoke test with curl

Before involving Claude, prove the credentials work. Load `.env` into your shell so the secret doesn't have to be typed (or land in your history):

```bash
set -a; . ./.env; set +a
```

Get a token:

```bash
curl -s -X POST "$SN_INSTANCE_URL/oauth_token.do" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=client_credentials" \
  --data-urlencode "client_id=$SN_CLIENT_ID" \
  --data-urlencode "client_secret=$SN_CLIENT_SECRET"
```

You want JSON with an `access_token` and `expires_in` (usually 1800). If you get HTML, the instance is asleep. If you get `access_denied`, recheck step 3 and the application user from step 4.

Then use it:

```bash
TOKEN=<access_token from above>
curl -s "$SN_INSTANCE_URL/api/now/table/incident?sysparm_limit=1&sysparm_fields=number,short_description" \
  -H "Authorization: Bearer $TOKEN" -H "Accept: application/json"
```

One incident back means you're done. A 403 means the token works but `mcp.agent` is missing `itil`. An empty `result` on a PDI with demo data usually means the token is mapped to the wrong user.

Then `npm run build && npm run inspect` and try `search_incidents`.

## 7. Optional: basic auth for a first test

If OAuth is fighting you and you just want to see the server work, basic auth is fine for a first run:

```
SN_AUTH_MODE=basic
SN_USERNAME=mcp.agent
SN_PASSWORD=<the password from step 2>
```

The catch: the password is a long-lived credential for the account, it travels with every request, and there's no way to scope or expire it short of changing it. Client credentials give you short-lived tokens and a secret you can rotate without touching the user. Use basic to get unstuck, then switch back. And never put the admin account here.

## 8. Optional: rate limit mcp.agent

The server already limits itself to `MCP_RATE_LIMIT_PER_MIN` calls (60 by default). If you'd like ServiceNow to enforce a ceiling too, in case a future version of this server has a bug, add an inbound REST rate limit:

1. Go to System Web Services > REST > Rate Limit Rules (the table is `sys_rate_limit_rules`) and click New.
2. Name it, set REST API to the Table API (or leave it at all APIs), and set the user to `mcp.agent`.
3. Pick a limit per hour, say 1000.

When the rule trips, ServiceNow answers 429 with a Retry-After header, and the server passes a "wait and don't loop" message back to the model. The exact form fields differ a little by release.

## Undoing all of this

Deactivate the OAuth integration (or delete the Application Registry record), set `mcp.agent` to inactive, and set the property back to `false` if nothing else uses it. On a PDI you can also just let it get reclaimed, which ServiceNow will do for you eventually whether you ask or not.

## Sources

- [Configure an OAuth client credential grant (Machine Identity Console)](https://www.servicenow.com/docs/r/platform-security/authentication/configure-an-oauth-client-credential-grant.html)
- [Create the Client Credentials system property](https://www.servicenow.com/docs/r/platform-security/authentication/create-cc-sys-prop.html)
- [New inbound integrations](https://www.servicenow.com/docs/r/platform-security/authentication/new-inbound-integrations.html)
- [Add the OAuth Application User (Yokohama)](https://www.servicenow.com/docs/bundle/yokohama-platform-security/page/integrate/authentication/task/add-oauth-application-user.html)
- [Client Credentials concept (Xanadu)](https://docs.servicenow.com/bundle/xanadu-platform-security/page/integrate/authentication/concept/client-credentials.html)
- [Community thread: latest OAuth 2.0 setup in ServiceNow](https://www.servicenow.com/community/developer-forum/latest-oauth-2-0-setup-in-servicenow/td-p/3571675)
- [Choose the right OAuth grant type for a ServiceNow integration](https://www.servicenow.com/community/platform-privacy-security-blog/choose-the-right-oauth-grant-type-for-servicenow-integration/ba-p/3385352)
