// The letters of our pixel font as dots, for pictures that are painted on the server, where there is no font.
//
// They are those of Jersey 10, Copyright 2023 The Soft Type Project Authors (https://github.com/scfried/soft-type-jersey), under
// the SIL Open Font License 1.1 (`src/assets/OFL.txt`).

/** How far the next sign begins behind this one, and its dots from the line that it stands on: above it `y` is below zero.
 *  The dots of a `fine` one are smaller than those of a letter. */
export type Sign = { wide: number; dots: readonly (readonly [x: number, y: number])[]; fine?: true };

/** A capital is so many dots high. Its strokes are two thick. */
export const CAPITAL = 10;
const BLANK: Sign = { wide: 4, dots: [] };
/** The row that lies under the line. */
const LINE = 13;

/** The signs from a code on, one after the other: the width, the first row, and then the rows with four dots to a figure. */
const TABLE: [from: number, signs: string][] = [
  [0x21, `
33ccccccc0cc 63d8d8d8 c30cc0cc3fe198198330330ff8660660 82107cfed6d0fc7e16d6fe7c10 c320470cd987302600c819c33661c408 b3780fc0cc0cc0780fd8cf8c70ff87dc
33ccc 533060c0c0c0c0c0c0c0c06030 53c060303030303030303060c0 6320a82050 753030fcfc3030 3bcc48 77fcfc 3bcc 63181818303030606060c0c0c0
7378fcccccccccccccfc78 43ee66666666 837cfec60e1c3870e0fefe 837cfec6063c3c06c6fe7c 730c1c3c6cccccfcfc0c0c 73fcfcc0c0f87c0cccfc78
837cfec6c0fcfec6c6fe7c 73fcfc0c0c1c3838303030 837cfec6c67cfec6c6fe7c 837cfec6c6fe7e06c6fe7c 35cc0000cc 35cc0000cc48 940701f07c0f00e00f007c01f0070
76fcfc00fcfc 94e00f803e00f00700f03e0f80e00 7378fccc1c383030003030 c33f87fce0ecf6df6db6df6cdce007f83f0 8310387ceec6c6fefec6c6 83fcfec6c6fcfec6c6fefc
837cfee6c0c0c0c0e6fe7c 83fcfecec6c6c6c6cefefc 73fcfcc0c0f8f8c0c0fcfc 73fcfcc0c0f8f8c0c0c0c0 837cfee6c0dedec6e6fe7c 83c6c6c6c6fefec6c6c6c6
33cccccccccc 730c0c0c0c0c0c0cdcfc78 73ccccccd8f0f8dccccccc 63c0c0c0c0c0c0c0c0f8f8 a3c18e38f78ff8dd8c98c18c18c18c18 93e30e30f30f30fb0db0df0cf0cf0c70
837cfeeec6c6c6c6eefe7c 83fcfec6c6c6fefcc0c0c0 837cfeeec6c6c6c6eefe781e0e 83fcfec6c6c6fcfec6c6c6 837cfec6c0fc7e06c6fe7c 73fcfc3030303030303030
83c6c6c6c6c6c6c6eefe7c 83c6c6c6c6c6c6ee7c3810 b3cccccccccccccccccccccffc738210 83c6c6ee7c387ceec6c6c6 93c30c30c30c30e707e03c0180180180
93ff0ff00700e01c0380700e00ff0ff0 53f0c0c0c0c0c0c0c0c0c0f0 63c0c0c0606060303030181818 53f0303030303030303030f0 84387ceec6 8dfefe 318c6
857cfe067efec6fe76 83c0c0dcfec6c6c6c6fefc 857cfec6c0c0c6fe7c 8306067efec6c6c6c6fe76 857cfec6fefec0fe7c 63387860f8f86060606060 857efec6c6c6fe7606fe7c
83c0c0dcfec6c6c6c6c6c6 32cc00ccccccc 436606666666ec 73c0c0ccccd8f0d8cccccc 33cccccccccc b5d98ffccccccccccccccccccc 85dcfec6c6c6c6c6c6
857cfec6c6c6c6fe7c 85dcfec6c6c6c6fefcc0c0 857efec6c6c6c6fe760606 75d8fce8c0c0c0c0c0 7578fcc0f87c0cfc78 63206060f8f86060607838 85c6c6c6c6c6c6fe76
85c6c6c6c6ee7c3810 b5cccccccccccccccedc7f8330 85c6ee7c387ceec6c6 75ccccccccec7c3870e0c0 85fefe0e1c3870fefe 533060606060c0c06060606030 33cccccccccccc
53c060606060303060606060c0 8672fefe9c`],
  [0xa1, `
33cc0ccccccc 84107cfed6d0d6fe7c10 73387c6c6060f860c0fcfc - 93c30c30c30e707e03c07e01807e0180 - 7378fcc47078cccc78388cfc78 52d8d8
c33f87fce0ece6de6d86de6ce6e0e7fc3f8 857cfe067efec6fe76 b510839c738e7073839c108 - - 937e0ff0c30db0d30c30ff07e0 51f8f8 713078cccc7830 - - - 3126c -
7374f4f4f4741414141414 37cc 2d84cc - 857cfec6c6c6c6fe7c b5420e7073839c738e70420 - - - 73303000303070e0ccfc78 8030180010387ceec6c6fefec6c6
8018100010387ceec6c6fefec6c6 80386c0010387ceec6c6fefec6c6 805c080010387ceec6c6fefec6c6 806c6c0010387ceec6c6fefec6c6 8028380010387ceec6c6fefec6c6
d313f03bf07f00ef00c7e0c7e0ff00ff00c7f0c7f0 837cfee6c0c0c0c0e6fe7c10081818 70301800fcfcc0c0f8f8c0c0fcfc 70181000fcfcc0c0f8f8c0c0fcfc
70386c00fcfcc0c0f8f8c0c0fcfc 706c6c00fcfcc0c0f8f8c0c0fcfc 30c60cccccccccc 30640cccccccccc 40f906666666666 50cccc0030303030303030303030
937e07f0670630fb0fb06306707f07e0 902e0040000e30e30f30f30fb0db0df0cf0cf0c70 803018007cfeeec6c6c6c6eefe7c 801810007cfeeec6c6c6c6eefe7c
80386c007cfeeec6c6c6c6eefe7c 805c08007cfeeec6c6c6c6eefe7c 806c6c007cfeeec6c6c6c6eefe7c 8544ee7c387cee44 c31f03f83be31c3783d8718fb83f81f0
80301800c6c6c6c6c6c6c6eefe7c 80181000c6c6c6c6c6c6c6eefe7c 80386c00c6c6c6c6c6c6c6eefe7c 806c6c00c6c6c6c6c6c6c6eefe7c
900c0080000c30c30c30c30e707e03c0180180180 83c0c0fcfec6c6fcfcc0c0 837cfec6c6dcdec6c6dedc 81203018007cfe067efec6fe76 81081830007cfe067efec6fe76
8110386c007cfe067efec6fe76 8020745c08007cfe067efec6fe76 826c6c007cfe067efec6fe76 81382838007cfe067efec6fe76 c57dcffe0667feffece0ffe77c
857cfec6c0c0c6fe7c10081818 81203018007cfec6fefec0fe7c 81081830007cfec6fefec0fe7c 8110386c007cfec6fefec0fe7c 826c6c007cfec6fefec0fe7c 318c600ccccccc
3126c00ccccccc 416f9006666666 52cccc000030303030303030 8314381c0e7efec6c6fe7c 8020745c0800dcfec6c6c6c6c6c6 81203018007cfec6c6c6c6fe7c
81081830007cfec6c6c6c6fe7c 8110386c007cfec6c6c6c6fe7c 8020745c08007cfec6c6c6c6fe7c 826c6c007cfec6c6c6c6fe7c 74303000fcfc003030
a53e87f86306f07b0630ff0be0 8120301800c6c6c6c6c6c6fe76 8108183000c6c6c6c6c6c6fe76 8110386c00c6c6c6c6c6c6fe76 826c6c00c6c6c6c6c6c6fe76
7108183000ccccccccec7c3870e0c0 83c0c0dcfec6c6c6c6fefcc0c0 71cccc0000ccccccccec7c3870e0c0 807c7c0010387ceec6c6fefec6c6 817c7c00007cfe067efec6fe76
807c380010387ceec6c6fefec6c6 81447c38007cfe067efec6fe76 8310387ceec6c6fefec6c602040606 857cfe067efec6fe7602040606 801810007cfee6c0c0c0c0e6fe7c
81081830007cfec6c0c0c6fe7c - - 803030007cfee6c0c0c0c0e6fe7c 823030007cfec6c0c0c6fe7c 803810007cfee6c0c0c0c0e6fe7c 816c3810007cfec6c0c0c6fe7c
80381000fcfecec6c6c6c6cefefc a10180180680607e0fe0c60c60c60c60fe0760 937e07f0670630fb0fb06306707f07e0 930601f00607e0fe0c60c60c60fe0760
707c7c00fcfcc0c0f8f8c0c0fcfc 817c7c00007cfec6fefec0fe7c - - 70303000fcfcc0c0f8f8c0c0fcfc 823030007cfec6fefec0fe7c 73fcfcc0c0f8f8c0c0fcfc04080c0c
857cfec6fefec0fe7c08101818 70381000fcfcc0c0f8f8c0c0fcfc 816c3810007cfec6fefec0fe7c - - 807c38007cfee6c0dedec6e6fe7c 81223e1c007efec6c6c6fe7606fe7c
803030007cfee6c0dedec6e6fe7c 821818007efec6c6c6fe7606fe7c 837cfee6c0dedec6e6fe7c0018180810 8008101818007efec6c6c6fe7606fe7c - -
a3630ff8ff86307f07f0630630630630 93600f806006e07f0630630630630630 - - 40ff06666666666 41ff0006666666 - - 33cccccccccc48cc 33cc0ccccccc48cc
30cc0cccccccccc 36ccccccc a3c18c18c18c18c18c18c18db8df8cf0 73cccc00cccccccccccccc1c18 - - 73ccccccd8f0f8dccccccc0030301020
73c0c0ccccd8f0d8cccccc0030301020 - 60604000c0c0c0c0c0c0c0c0f8f8 406c06666666666 63c0c0c0c0c0c0c0c0f8f80030301020 33cccccccccc0cc48
720cccc4c0c0c0c0c0c0f8f8 513030d0c0c0c0c0c0c0c0c0c0 - - 73606068787060e0e07c7c 733030303c3870f0303030 900c0080000e30e30f30f30fb0db0df0cf0cf0c70
8108183000dcfec6c6c6c6c6c6 93e30e30f30f30fb0db0df0cf0cf0c70000180180080100 85dcfec6c6c6c6c6c60018180810 901c0080000e30e30f30f30fb0db0df0cf0cf0c70
816c381000dcfec6c6c6c6c6c6 - 93e30e30f30f30fb0db0df0cf0cf0c70030030060 85dcfec6c6c6c6c6c6060c 807c7c007cfeeec6c6c6c6eefe7c
817c7c00007cfec6c6c6c6fe7c - - 806cd8007cfeeec6c6c6c6eefe7c 8112366c007cfec6c6c6c6fe7c b37fcffcee0c60c78c78c60ee0ffc7fc c57fcffec66c7ec7ec60ffe7fc
80181000fcfec6c6c6fcfec6c6c6 7108183000d8fce8c0c0c0c0c0 83fcfec6c6c6fcfec6c6c60030301020 75d8fce8c0c0c0c0c00060602040 80381000fcfec6c6c6fcfec6c6c6
716c381000d8fce8c0c0c0c0c0 801810007cfec6c0fc7e06c6fe7c 710818300078fcc0f87c0cfc78 - - 837cfec6c0fc7e06c6fe7c10081818 7578fcc0f87c0cfc7820103030
803810007cfec6c0fc7e06c6fe7c 716c38100078fcc0f87c0cfc78 - - 70381000fcfc3030303030303030 610c0c246060f8f86060607838 - - - -
807c7c00c6c6c6c6c6c6c6eefe7c 817c7c0000c6c6c6c6c6c6fe76 807c3800c6c6c6c6c6c6c6eefe7c 81447c3800c6c6c6c6c6c6fe76 80283800c6c6c6c6c6c6c6eefe7c
8138283800c6c6c6c6c6c6fe76 806cd800c6c6c6c6c6c6c6eefe7c 8112366c00c6c6c6c6c6c6fe76 83c6c6c6c6c6c6c6eefe7c08101818 85c6c6c6c6c6c6fe7602040606
b01e0120000cccccccccccccccccccccffc738210 b00c01e0120000000cccccccccccccccedc7f8330 903c0240000c30c30c30c30e707e03c0180180180
703078480000ccccccccec7c3870e0c0 90660660000c30c30c30c30e707e03c0180180180 900c0080000ff0ff00700e01c0380700e00ff0ff0 8108183000fefe0e1c3870fefe
90180180000ff0ff00700e01c0380700e00ff0ff0 82303000fefe0e1c3870fefe 901c0080000ff0ff00700e01c0380700e00ff0ff0 816c381000fefe0e1c3870fefe`],
  [0x218, "837cfec6c0fc7e06c6fe7c0018180810 7578fcc0f87c0cfc780030301020 73fcfc30303030303030300030301020 63206060f8f860606078380030301020"],
  [0x1e80, `
b00c0060000cccccccccccccccccccccffc738210 b10800c0060000cccccccccccccccedc7f8330 b0060040000cccccccccccccccccccccffc738210
b10200600c0000cccccccccccccccedc7f8330 b0330330000cccccccccccccccccccccffc738210 b1330330000000cccccccccccccccedc7f8330`],
  [0x2013, "87fefe b7ffcffc - - - 3348cc 33cc48 3bcc48 - 634890d8d8 63d8d84890 6bd8d84890 - - - 46eee - - - 9bdb0db0"],
  [0x20ac, "943e07f0630f80600f806307f03e0"],
  [0x2122, "h3fd830fdc7031ef031ff031bb03193031830318303183031830"],
  [0x2212, "77fcfc"],
];

const signs = new Map<string, Sign>([[" ", BLANK]]);
for (const [from, block] of TABLE) {
  block.trim().split(/\s+/).forEach((sign, i) => {
    if (sign === "-") return;
    const [wide, top] = [parseInt(sign[0], 36), parseInt(sign[1], 36)];
    const figures = Math.ceil(wide / 4);
    const dots = [...sign.slice(2)].flatMap((figure, at) => {
      const [left, y] = [(at % figures) * 4, top + Math.floor(at / figures) - LINE];
      return [0, 1, 2, 3].filter((k) => (parseInt(figure, 16) >> (3 - k)) & 1).map((k) => [left + k, y] as const);
    });
    signs.set(String.fromCodePoint(from + i), { wide, dots });
  });
}

/** One letter, figure or mark of the font. */
export const letter = (char: string): Sign | undefined => signs.get(char);
