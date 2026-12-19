# Use your GitHub account for pull request actions

In **Settings → Source control & issues → GitHub**, find **GitHub PR actions on this device**.
Save a personal access token there on each phone, desktop or browser you use. The separate
server token field changes the account the server uses for routine work.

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
