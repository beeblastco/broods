# Single sign-on

Let your people sign in to Broods with their work account. A person's first sign-in through single sign-on (SSO) creates their user and puts them in your organization, so nobody has to invite them.

Changing SSO needs your own `broods login` with `members:write`. Keys and roles cannot read or change it. The same settings are in the SDK (`getSso`, `updateSso`, `addSsoConnection`, `removeSsoConnection`, `ssoPortalLink`), the [MCP server](../reference/cli.md#mcp) and the [API reference](/api-reference).

## Self-hosted: add a connection

A connection serves one email domain and its subdomains. A domain has one connection across the whole deployment.

OIDC, with the client your identity provider issued:

```bash
printf %s "$CLIENT_SECRET" | broods sso add-oidc --domain acme.com --issuer https://login.acme.com --client-id broods
```

SAML 2.0, with the identity provider's entity id, sign-in URL and signing certificate:

```bash
broods sso add-saml --domain acme.com --entity-id https://idp.acme.com/saml --sso-url https://idp.acme.com/saml/sso --certificate-file idp.pem
```

Both print what to register at the identity provider:

| Type | Register                                                                    |
| ---- | --------------------------------------------------------------------------- |
| OIDC | The redirect URI                                                            |
| SAML | The ACS URL, and the service provider entity id, which is also its metadata |

`broods sso` lists the connections with these URLs again. `broods sso remove acme.com` removes one; people it brought in keep their memberships.

An OIDC client secret is encrypted at rest with the organization's account key, like every other account secret, and is decrypted only while Broods talks to the identity provider. Adding or removing a connection and changing the default role or group rules each land in the audit log (`broods audit`).

People then sign in on the dashboard's sign-in page with their work email.

## Who lands where

| When                      | What happens                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------- |
| A person's first sign-in  | They join the connection's organization with its default role, `member` unless set |
| They are in a ruled group | They also join the organization the group rule names, with the rule's role         |
| Every later sign-in       | No membership changes                                                              |

```bash
broods sso set --default-role member --group-rule platform-admins=<orgId>:admin
```

Groups come from the OIDC `groups` claim or the SAML `groups` attribute. Name another with `--groups-claim` or `--groups-attribute` when you add the connection. A rule can name only an organization whose members you manage, and a role you can grant.

## Managed service

On the managed service, your IT admin sets SSO up in the WorkOS Admin Portal:

```bash
broods sso portal          # SSO connection
broods sso portal dsync    # directory sync
```

The link is short-lived; open it or hand it to your IT admin right away. People signed in through your organization's connection join with the default role. When your directory or WorkOS removes someone, they leave the organization, except the owner. Group rules apply to self-hosted connections only.

## Break-glass sign-in

A self-hosted dashboard always accepts the admin key on its sign-in page, so a broken identity provider never locks you out.

## Gotchas

- Directory sync (SCIM) is not available on self-hosted Broods yet. Remove people from the organization yourself.
- A connection for `acme.com` also serves `eu.acme.com`, so a second connection for a subdomain is refused.
- An identity provider on a private network needs your operator's permission first. See [Self-hosting](../internals/self-hosting.md#single-sign-on).
