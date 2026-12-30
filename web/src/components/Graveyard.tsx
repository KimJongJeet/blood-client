"use client";

import { House } from "@phosphor-icons/react";
import { useState } from "react";
import { ButtonLink } from "@/components/Button";
import { Panorama } from "@/components/Panorama";
import { Graveyard as Scene } from "@/lib/graveyard";

/** Where somebody ends up who asked for a page that is not there. */
export function Graveyard() {
  const [scene] = useState(() => new Scene());
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Panorama title="Rest in peace" lead="This page is dead, or it never lived." show={scene} high="lg:min-h-[680px]">
        <ButtonLink icon={House} href="/">Go home</ButtonLink>
      </Panorama>
    </main>
  );
}
