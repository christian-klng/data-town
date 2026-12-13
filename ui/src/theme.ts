import { createTheme, type MantineColorsTuple } from "@mantine/core";

/** Aussehen „Linear hell“ aus dem UI-Konzept Data Town. Vorerst nur hell. */

export const T = {
  accent: "#5E6AD2",
  accentSoft: "#F3F4FD",
  accentSoft2: "#E3E6FB",
  accentSoft3: "#CBD0F6",
  text: "#1B1B1F",
  text2: "#3F3F46",
  muted: "#6B6F76",
  faint: "#A1A1AA",
  border: "#E4E4E7",
  divider: "#EDEDEF",
  divider2: "#F1F1F3",
  active: "#EBEBEE",
  appBg: "#F5F5F6",
  popupShadow: "0 16px 40px rgba(17,17,26,.12), 0 2px 6px rgba(17,17,26,.05)",
  chipShadow: "0 1px 2px rgba(0,0,0,.06), 0 4px 12px rgba(0,0,0,.04)",
} as const;

const brand: MantineColorsTuple = [
  "#F3F4FD",
  "#E3E6FB",
  "#CBD0F6",
  "#AEB5EF",
  "#8F98E3",
  "#7681DA",
  "#5E6AD2",
  "#4A55B8",
  "#3D479A",
  "#30387A",
];

export const theme = createTheme({
  primaryColor: "brand",
  primaryShade: 6,
  colors: { brand },
  black: T.text,
  fontFamily: '"Inter Variable", Inter, system-ui, -apple-system, sans-serif',
  fontSizes: { xs: "11px", sm: "12px", md: "13px", lg: "15px", xl: "17px" },
  lineHeights: { xs: "1.4", sm: "1.45", md: "1.5", lg: "1.5", xl: "1.4" },
  radius: { xs: "4px", sm: "6px", md: "6px", lg: "10px", xl: "12px" },
  defaultRadius: "sm",
  shadows: { md: T.chipShadow, xl: T.popupShadow },
  headings: {
    fontWeight: "600",
    sizes: {
      h1: { fontSize: "24px", lineHeight: "1.3" },
      h2: { fontSize: "20px", lineHeight: "1.3" },
      h3: { fontSize: "17px", lineHeight: "1.35" },
      h4: { fontSize: "15px", lineHeight: "1.4" },
    },
  },
  components: {
    Button: { defaultProps: { size: "sm" } },
    TextInput: { defaultProps: { size: "sm" } },
    PasswordInput: { defaultProps: { size: "sm" } },
    Select: { defaultProps: { size: "sm" } },
    Textarea: { defaultProps: { size: "sm" } },
    Modal: { defaultProps: { radius: "xl", shadow: "xl" } },
    Paper: { defaultProps: { radius: "xl" } },
    Badge: { defaultProps: { radius: "sm" }, styles: { root: { textTransform: "none", fontWeight: 500, letterSpacing: 0 } } },
  },
});
