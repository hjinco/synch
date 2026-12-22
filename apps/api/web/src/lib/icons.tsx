import type { ComponentType } from "react";
import {
  ChevronDown,
  XClose,
  File01,
  Minus,
  Plus,
  AlertCircle,
  Eye,
  EyeOff,
  InfoCircle,
} from "@untitledui/icons";

interface IconProps {
  size?: number;
  strokeWidth?: number;
  className?: string;
}
export type IconComponent = ComponentType<IconProps>;

function adapt(
  Glyph: ComponentType<{
    width?: number;
    height?: number;
    strokeWidth?: number;
    className?: string;
  }>,
): IconComponent {
  return function FluidIcon({ size, ...props }) {
    return <Glyph width={size} height={size} {...props} />;
  };
}

export const icons = {
  "chevron-down": adapt(ChevronDown),
  x: adapt(XClose),
  file: adapt(File01),
  minus: adapt(Minus),
  plus: adapt(Plus),
  "circle-alert": adapt(AlertCircle),
  eye: adapt(Eye),
  "eye-off": adapt(EyeOff),
  info: adapt(InfoCircle),
};
