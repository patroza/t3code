// Fork-only (mobile-download): every file attachment in the feed offers a download.
import { useGT } from "gt-react-native";
import type { ComponentType } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";

/** Upstream shows the download button only on standalone file attachments. */
export const FORK_FILE_ATTACHMENTS_DOWNLOAD: boolean = true;

/** Adds a download button beside a file card header when the card is given `onDownload`. */
export function withForkDownloadButton<
  Props extends { readonly source: { readonly name?: string }; readonly onDownload?: () => void },
>(Header: ComponentType<Props>) {
  return function ForkDownloadableFileCardHeader(props: Props) {
    const gt = useGT();
    if (!props.onDownload) return <Header {...props} />;
    return (
      <View className="h-[72px] flex-row items-center">
        <View className="min-w-0 flex-1">
          <Header {...props} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Download ${{ name: props.source.name }}`}
          onPress={props.onDownload}
          className="mr-1 min-h-11 w-11 items-center justify-center rounded-lg active:bg-subtle"
        >
          <SymbolView name="arrow.down" size={16} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      </View>
    );
  };
}
