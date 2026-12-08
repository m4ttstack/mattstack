import React from "react";
import Link from "@docusaurus/Link";
import useBaseUrl from "@docusaurus/useBaseUrl";
import useDocusaurusContext from "@docusaurus/useDocusaurusContext";

export default function NavbarLogo(): React.JSX.Element {
  // The site title is the brand's display name (docusaurus.config.ts).
  const { siteConfig } = useDocusaurusContext();
  return (
    <Link to="/" className="navbar__brand ms-brand" aria-label={`${siteConfig.title} docs`}>
      <img className="site-logo" src={useBaseUrl("/img/horsey-logo.svg")} alt="" />
    </Link>
  );
}
