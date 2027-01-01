// Metro cannot load a package from pnpm's shared store on demand: the address it hands out starts
// at the home folder, and it looks for it in the worktree. So a development server puts the whole
// app in the first bundle. Expo sets NODE_ENV before it loads the Metro config and reads this
// variable for each address. Not a .env file: desktop packaging refuses a source with one.
if (process.env.NODE_ENV === "development") {
  process.env.EXPO_NO_METRO_LAZY ??= "1";
}
