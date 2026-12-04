import React from "react";
import Link from "@docusaurus/Link";
import useBaseUrl from "@docusaurus/useBaseUrl";

export default function NavbarLogo(): React.JSX.Element {
  return (
    <Link to="/" className="navbar__brand ms-brand" aria-label="horsey docs">
      <img className="horsey-mark" src={useBaseUrl("/img/horsey-mark-32.svg")} alt="" />
      <span className="brand-name">docs</span>
    </Link>
  );
}
