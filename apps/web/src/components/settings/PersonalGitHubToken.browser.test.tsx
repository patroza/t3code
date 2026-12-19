import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { PersonalGitHubToken } from "./PersonalGitHubToken";

it("saves and removes the device token without displaying it again", async () => {
  await using screen = await render(<PersonalGitHubToken />);
  const field = screen.getByLabelText("GitHub PR actions on this device");
  await expect.element(field).toBeEnabled();
  await field.fill("test-device-credential");
  await screen.getByRole("button", { name: "Save" }).click();
  const remove = screen.getByRole("button", { name: "Remove" });
  await expect.element(remove).toBeVisible();
  await expect.element(field).toHaveValue("");
  await remove.click();
  await expect.element(remove).not.toBeInTheDocument();
});
