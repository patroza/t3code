# Use your GitHub account for pull request actions

In **Settings → Source control & issues → GitHub**, find **GitHub PR actions on this device**.
Choose one sign-in method on each device. The separate server token field changes the
account the server uses for routine work.

- **Mobile** — Enter the public client ID of a GitHub OAuth App with device flow enabled.
  Select **Sign in with GitHub**, then **Copy code and open GitHub**. Check the app name,
  paste the code, approve access and return to T3 Code. The phone renews access directly
  with GitHub. If you revoke access, sign in again.
- **Desktop** — Run `gh auth login --hostname github.com` on the desktop you use to control
  T3 Code, then select **Use local GitHub CLI**. Actions use the active CLI account on
  that computer. Signing out of the CLI blocks personal actions until you sign in again.
- **Any client** — Save a personal access token. Saving one replaces the previous method.

If you run your own fork, [register an OAuth App](https://github.com/settings/applications/new)
once and enable **Device Flow**. Use your project page for the homepage and a loopback URL
such as `http://127.0.0.1/` for the required callback field. Device sign-in uses no callback
server. Share only the public client ID with your devices. The app requests `repo`,
`read:org` and `offline_access`. Organizations may require approval.

Your device sends the token to the selected T3 server when you open viewer-specific controls
or conversations and when you act on a GitHub.com pull request. Only use this with servers you
trust. The server uses it for the request without saving it as a server credential. The browser
stores it in the site's local data. Desktop and mobile use their protected connection storage.

Approvals, comments, reactions, viewed files, labels, reviewer requests and merges use your
account, even when the server has a reviewer App. PR lists, branch status, background checks
and agent jobs keep their existing credentials. If the server needs an update or GitHub refuses
your token, the action fails. Select **Remove** to return to the server's usual accounts.

Give the token access only to the repositories and operations you need. **Merge as admin**
appears for a personal repository administrator on eligible single pull requests. Confirming
asks GitHub to merge the displayed commit directly. GitHub still enforces rules that your
account cannot bypass.
