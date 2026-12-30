import { ENTRYPOINT_PORT } from "@/lib/docs/facts";
import { ByteMap } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Exchange } from "../Exchange";
import { Me } from "../figures/Me";
import { Flow } from "../Flow";
import { Table } from "../Table";
import { C, Callout, P } from "../Text";

const Part = partsOf("joining");
const zeros = (n: number) => "00".repeat(n);

export function Joining() {
  return (
    <Chapter slug="joining">
      <Part id="hello">
        <Exchange
          label="The hello between the node and an entrypoint"
          left="Blood Client"
          right="Entrypoint"
          messages={[
            { from: "left", name: "Hello", bytes: "21 bytes", says: "Four zero bytes, eight ports we do not want probed, a newline." },
            { from: "right", name: "I see you", bytes: "27 bytes", says: "The address our question came from, and the shred version." },
          ]}
          caption={`Over TCP, port ${ENTRYPOINT_PORT}. The node goes through five entrypoints and stops at the first that answers. Then the line is closed for good.`}
        />
      </Part>

      <Part id="question">
        <ByteMap
          label="The question, 21 bytes"
          size={21}
          columns={[21, 11]}
          bytes={`${zeros(20)}0a`}
          fields={[
            { name: "Zeros", at: 0, size: 4, tone: "still", note: "Always zero. A browser would put letters here." },
            { name: "Eight ports", at: 4, size: 16, tone: "number", note: "Four for TCP and four for UDP, two bytes each. An entrypoint would try to reach them. We name none." },
            { name: "Newline", at: 20, size: 1, tone: "seal", note: "The end of the question." },
          ]}
        />
        <Source name="question" />
      </Part>

      <Part id="answer">
        <ByteMap
          label="The answer, 27 bytes"
          size={27}
          columns={[27, 14]}
          bytes={`${zeros(4)}${zeros(4)}--------01adc3${zeros(12)}`}
          fields={[
            { name: "Zeros", at: 0, size: 4, tone: "still", note: "Skipped." },
            { name: "Kind of address", at: 4, size: 4, tone: "number", note: "0 for IPv4, 1 for IPv6. Anything else ends the reading." },
            { name: "Our address", at: 8, size: 4, tone: "key", note: "Where the entrypoint sees us, router and all. Not shown here." },
            { name: "Mark", at: 12, size: 1, tone: "number", note: "1 says that a shred version follows. Without one we ask the next entrypoint." },
            { name: "Shred version", at: 13, size: 2, tone: "seal", note: "A number that changes when the network forks. Every record we sign has to carry it.", value: "50,093" },
            { name: "Room", at: 15, size: 12, tone: "still", note: "An IPv6 address would need these twelve bytes as well." },
          ]}
        />
        <Source name="welcome" />
      </Part>

      <Part id="identity">
        <Flow
          label="How the node gets its name: random bytes, a key pair, a name in base58"
          wide={{
            size: [696, 124],
            boxes: [
              { at: [0, 12], size: [190, 100], title: "32 random bytes", lines: ["from the system"] },
              { at: [253, 12], size: [190, 100], title: "Key pair", lines: ["Ed25519"], look: "heart" },
              { at: [506, 12], size: [190, 100], title: "Our name", lines: ["the public key in base58"] },
            ],
            veins: [{ through: [[190, 62], [250, 62]] }, { through: [[443, 62], [503, 62]] }],
          }}
          tall={{
            size: [343, 336],
            boxes: [
              { at: [50, 2], size: [243, 84], title: "32 random bytes", lines: ["from the system"] },
              { at: [50, 126], size: [243, 84], title: "Key pair", lines: ["Ed25519"], look: "heart" },
              { at: [50, 250], size: [243, 84], title: "Our name", lines: ["the public key in base58"] },
            ],
            veins: [{ through: [[171, 86], [171, 123]] }, { through: [[171, 210], [171, 247]] }],
          }}
        />
        <Callout look="rule" title="The key never touches the disk">
          It is made at start and dies with the process. A restart makes a new node, and there is no key file to steal.
        </Callout>
        <Me />
        <P>
          With its name every node also says which client it runs. Ours is number <C>0xB10D</C>, 45,325 in plain digits. Nobody else in the roster uses it.
        </P>
      </Part>

      <Part id="sockets">
        <Table
          label="The sockets of the node"
          head={["Socket", "Port", "Who speaks first"]}
          named={[1]}
          widths="150px 200px minmax(0,1fr)"
          rows={[
            ["Gossip, UDP", "any that is free", "We do. With GOSSIP_PORT set the node lists itself, and others may call."],
            ["Repair, UDP", "any that is free", "We do, always."],
            ["Leaders, UDP", "any that is free", "We do, when somebody signs a swap."],
            ["Turbine, UDP", "TVU_PORT", "The network does: it sends shreds to a node that lists this port. Without one, repair brings them all."],
            ["Feed, TCP", "4790, this machine only", "Whoever reads the feed. PORT and HOST move it."],
          ]}
        />
        <Callout title="It works without an open port">
          At home the node starts every conversation, and answers come back the way the question went. So it works behind a router, with nothing forwarded. Our
          server has a public address: there the node lists itself, and shreds come in by themselves.
        </Callout>
        <P>
          Every ten minutes one more question leaves through the gossip socket, to a time server. The clock of a PC is easily half a second off, and every block
          would look that much fresher or older than it is.
        </P>
      </Part>
    </Chapter>
  );
}
