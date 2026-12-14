import appIconUrl from "../../../../assets/concord/apple-touch-icon.png";

export function ConcordAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
