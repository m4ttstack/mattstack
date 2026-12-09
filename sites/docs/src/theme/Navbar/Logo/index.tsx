import React from "react";
import Link from "@docusaurus/Link";
import useBaseUrl from "@docusaurus/useBaseUrl";
import useDocusaurusContext from "@docusaurus/useDocusaurusContext";

export default function NavbarLogo(): React.JSX.Element {
  // The site title is the brand's display name (docusaurus.config.ts).
  const { siteConfig } = useDocusaurusContext();
  return (
    <Link to="/" className="navbar__brand ms-brand" aria-label={`${siteConfig.title} docs`}>
      <img className="navbar__logo" src={useBaseUrl("/img/app-icon.png")} alt="" width={26} height={26} />
      <span className="brand-name">
        matt<em>stack</em>
      </span>
    </Link>
  );
}
