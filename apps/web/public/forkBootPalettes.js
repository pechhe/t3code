(() => {
  const palettes = {
    graphite: {
      light: {
        background: "oklch(0.975 0.003 75)",
        foreground: "oklch(0.2 0.006 75)",
        accent: "oklch(0.57 0.19 33)",
        chrome: "oklch(0.975 0.003 75)",
      },
      dark: {
        background: "oklch(0.2 0.004 265)",
        foreground: "oklch(0.96 0.0028 265)",
        accent: "oklch(0.72 0.16 35)",
        chrome: "oklch(0.2 0.004 265)",
      },
    },
    lagoon: {
      light: {
        background: "oklch(0.975 0.01 195)",
        foreground: "oklch(0.23 0.035 195)",
        accent: "oklch(0.5 0.1 190)",
        chrome: "oklch(0.975 0.01 195)",
      },
      dark: {
        background: "oklch(0.225 0.022 205)",
        foreground: "oklch(0.965 0.00875 205)",
        accent: "oklch(0.78 0.12 185)",
        chrome: "oklch(0.225 0.022 205)",
      },
    },
    solstice: {
      light: {
        background: "oklch(0.975 0.014 90)",
        foreground: "oklch(0.27 0.04 220)",
        accent: "oklch(0.5 0.1 220)",
        chrome: "oklch(0.975 0.014 90)",
      },
      dark: {
        background: "oklch(0.22 0.028 215)",
        foreground: "oklch(0.965 0.0105 200)",
        accent: "oklch(0.73 0.11 210)",
        chrome: "oklch(0.22 0.028 215)",
      },
    },
    fjord: {
      light: {
        background: "oklch(0.975 0.012 250)",
        foreground: "oklch(0.3 0.04 250)",
        accent: "oklch(0.5 0.085 235)",
        chrome: "oklch(0.975 0.012 250)",
      },
      dark: {
        background: "oklch(0.27 0.024 258)",
        foreground: "oklch(0.95 0.00875 258)",
        accent: "oklch(0.78 0.08 225)",
        chrome: "oklch(0.27 0.024 258)",
      },
    },
    rosewater: {
      light: {
        background: "oklch(0.975 0.009 25)",
        foreground: "oklch(0.27 0.04 10)",
        accent: "oklch(0.55 0.14 8)",
        chrome: "oklch(0.975 0.009 25)",
      },
      dark: {
        background: "oklch(0.215 0.022 345)",
        foreground: "oklch(0.965 0.00875 10)",
        accent: "oklch(0.76 0.1 8)",
        chrome: "oklch(0.215 0.022 345)",
      },
    },
    alabaster: {
      light: {
        background: "oklch(0.976139 0 0)",
        foreground: "oklch(0.217787 0 0)",
        accent: "oklch(0.567026 0.154556 248.516)",
        chrome: "oklch(0.976139 0 0)",
      },
      dark: {
        background: "oklch(0.185441 0.009432 208.772)",
        foreground: "oklch(0.851419 0 0)",
        accent: "oklch(0.729714 0.105337 248.651)",
        chrome: "oklch(0.185441 0.009432 208.772)",
      },
    },
    amber: {
      light: {
        background: "oklch(0.972718 0.021721 92.504)",
        foreground: "oklch(0.295612 0.060502 86.178)",
        accent: "oklch(0.557553 0.128717 61.653)",
        chrome: "oklch(0.972718 0.021721 92.504)",
      },
      dark: {
        background: "oklch(0.144277 0.02995 99.534)",
        foreground: "oklch(0.893462 0.078668 86.219)",
        accent: "oklch(0.812419 0.170378 76.391)",
        chrome: "oklch(0.144277 0.02995 99.534)",
      },
    },
    ayu: {
      light: {
        background: "oklch(0.985104 0 0)",
        foreground: "oklch(0.479237 0.010212 248.041)",
        accent: "oklch(0.662702 0.157856 58.461)",
        chrome: "oklch(0.985104 0 0)",
      },
      dark: {
        background: "oklch(0.260852 0.023772 267.11)",
        foreground: "oklch(0.838341 0.011185 95.188)",
        accent: "oklch(0.870677 0.132524 82.737)",
        chrome: "oklch(0.260852 0.023772 267.11)",
      },
    },
    catppuccin: {
      light: {
        background: "oklch(0.957761 0.005767 264.532)",
        foreground: "oklch(0.43547 0.043008 279.325)",
        accent: "oklch(0.55467 0.250346 297.016)",
        chrome: "oklch(0.957761 0.005767 264.532)",
      },
      dark: {
        background: "oklch(0.242867 0.030357 283.911)",
        foreground: "oklch(0.87866 0.042552 272.277)",
        accent: "oklch(0.787146 0.11867 304.769)",
        chrome: "oklch(0.242867 0.030357 283.911)",
      },
    },
    cobalt: {
      light: {
        background: "oklch(0.974251 0.006843 247.895)",
        foreground: "oklch(0.27889 0.051488 243.917)",
        accent: "oklch(0.442216 0.151466 256.084)",
        chrome: "oklch(0.974251 0.006843 247.895)",
      },
      dark: {
        background: "oklch(0.316944 0.049475 241.693)",
        foreground: "oklch(0.956857 0.011759 239.907)",
        accent: "oklch(0.853626 0.174527 87.525)",
        chrome: "oklch(0.316296 0.030177 241.288)",
      },
    },
    codex: {
      light: {
        background: "oklch(0.964033 0.008244 91.483)",
        foreground: "oklch(0.30973 0.007547 128.735)",
        accent: "oklch(0.516608 0.071327 164.145)",
        chrome: "oklch(0.964033 0.008244 91.483)",
      },
      dark: {
        background: "oklch(0.211368 0.009553 159.155)",
        foreground: "oklch(0.927512 0.009578 119.586)",
        accent: "oklch(0.742779 0.096406 162.825)",
        chrome: "oklch(0.211368 0.009553 159.155)",
      },
    },
    dawnfox: {
      light: {
        background: "oklch(0.950453 0.010076 345.419)",
        foreground: "oklch(0.45974 0.062919 289.556)",
        accent: "oklch(0.617105 0.07377 305.698)",
        chrome: "oklch(0.950453 0.010076 345.419)",
      },
      dark: {
        background: "oklch(0.260352 0.038997 287.73)",
        foreground: "oklch(0.908787 0.02985 289.969)",
        accent: "oklch(0.775973 0.094506 304.994)",
        chrome: "oklch(0.260352 0.038997 287.73)",
      },
    },
    dayfox: {
      light: {
        background: "oklch(0.970151 0 0)",
        foreground: "oklch(0.300451 0.019233 63.634)",
        accent: "oklch(0.490948 0.076988 227.998)",
        chrome: "oklch(0.970151 0 0)",
      },
      dark: {
        background: "oklch(0.252944 0.028594 255.22)",
        foreground: "oklch(0.850924 0.001769 247.843)",
        accent: "oklch(0.684903 0.098268 256.112)",
        chrome: "oklch(0.252944 0.028594 255.22)",
      },
    },
    dracula: {
      light: {
        background: "oklch(0.986879 0.021403 95.277)",
        foreground: "oklch(0.239292 0 0)",
        accent: "oklch(0.509077 0.1878 287.145)",
        chrome: "oklch(0.986879 0.021403 95.277)",
      },
      dark: {
        background: "oklch(0.242788 0.019087 280.395)",
        foreground: "oklch(0.977477 0.007913 106.545)",
        accent: "oklch(0.742023 0.148546 301.883)",
        chrome: "oklch(0.242788 0.019087 280.395)",
      },
    },
    everforest: {
      light: {
        background: "oklch(0.973528 0.026053 90.095)",
        foreground: "oklch(0.476143 0.020655 229.4)",
        accent: "oklch(0.638809 0.149088 118.282)",
        chrome: "oklch(0.973528 0.026053 90.095)",
      },
      dark: {
        background: "oklch(0.32387 0.01528 240.422)",
        foreground: "oklch(0.829874 0.040522 86.053)",
        accent: "oklch(0.773207 0.090629 125.783)",
        chrome: "oklch(0.32387 0.01528 240.422)",
      },
    },
    ghost: {
      light: {
        background: "oklch(0.894236 0.023116 288.628)",
        foreground: "oklch(0.20415 0.043242 281.876)",
        accent: "oklch(0.46742 0.097633 233.855)",
        chrome: "oklch(0.894236 0.023116 288.628)",
      },
      dark: {
        background: "oklch(0.199558 0.015933 284.865)",
        foreground: "oklch(0.863584 0.030281 283.672)",
        accent: "oklch(0.768666 0.132903 233.832)",
        chrome: "oklch(0.199558 0.015933 284.865)",
      },
    },
    github: {
      light: {
        background: "oklch(1 0 0)",
        foreground: "oklch(0.254208 0.011124 254.038)",
        accent: "oklch(0.539924 0.190584 257.481)",
        chrome: "oklch(1 0 0)",
      },
      dark: {
        background: "oklch(0.176285 0.014021 258.357)",
        foreground: "oklch(0.942539 0.01105 243.657)",
        accent: "oklch(0.61819 0.193458 258.328)",
        chrome: "oklch(0.176285 0.014021 258.357)",
      },
    },
    gruvbox: {
      light: {
        background: "oklch(0.9559 0.022666 98.64)",
        foreground: "oklch(0.344068 0.006603 48.523)",
        accent: "oklch(0.635661 0.132403 78.216)",
        chrome: "oklch(0.9559 0.022666 98.64)",
      },
      dark: {
        background: "oklch(0.276848 0 0)",
        foreground: "oklch(0.894146 0.056589 89.24)",
        accent: "oklch(0.832487 0.159484 82.987)",
        chrome: "oklch(0.276848 0 0)",
      },
    },
    horizon: {
      light: {
        background: "oklch(0.97111 0.01153 37.422)",
        foreground: "oklch(0.360554 0.005758 0.314)",
        accent: "oklch(0.566662 0.22158 18.776)",
        chrome: "oklch(0.97111 0.01153 37.422)",
      },
      dark: {
        background: "oklch(0.236523 0.015656 274.121)",
        foreground: "oklch(0.849656 0.004319 236.508)",
        accent: "oklch(0.652672 0.186206 8.964)",
        chrome: "oklch(0.236523 0.015656 274.121)",
      },
    },
    kanagawa: {
      light: {
        background: "oklch(0.936254 0.022568 104.089)",
        foreground: "oklch(0.4519 0.025928 285.316)",
        accent: "oklch(0.463357 0.090053 301.411)",
        chrome: "oklch(0.936254 0.022568 104.089)",
      },
      dark: {
        background: "oklch(0.243319 0.017046 285.064)",
        foreground: "oklch(0.875521 0.039108 99.086)",
        accent: "oklch(0.638046 0.086991 301.697)",
        chrome: "oklch(0.243319 0.017046 285.064)",
      },
    },
    lobster: {
      light: {
        background: "oklch(0.9689 0.00419 56.375)",
        foreground: "oklch(0.260852 0.023772 267.11)",
        accent: "oklch(0.552618 0.18604 22.839)",
        chrome: "oklch(0.9689 0.00419 56.375)",
      },
      dark: {
        background: "oklch(0.210084 0.031763 264.665)",
        foreground: "oklch(0.919729 0.004032 286.32)",
        accent: "oklch(0.690947 0.19869 23.908)",
        chrome: "oklch(0.210084 0.031763 264.665)",
      },
    },
    matrix: {
      light: {
        background: "oklch(0.973221 0.009137 150.692)",
        foreground: "oklch(0.26728 0.054317 149.992)",
        accent: "oklch(0.566744 0.169591 146.1)",
        chrome: "oklch(0.973221 0.009137 150.692)",
      },
      dark: {
        background: "oklch(0.126682 0.012555 153.477)",
        foreground: "oklch(0.939308 0.100591 151.998)",
        accent: "oklch(0.87203 0.260928 145.99)",
        chrome: "oklch(0.126682 0.012555 153.477)",
      },
    },
    monokai: {
      light: {
        background: "oklch(0.983725 0.006587 106.52)",
        foreground: "oklch(0.27366 0.010867 114.803)",
        accent: "oklch(0.574466 0.210616 8.674)",
        chrome: "oklch(0.983725 0.006587 106.52)",
      },
      dark: {
        background: "oklch(0.289762 0.008326 317.716)",
        foreground: "oklch(0.990514 0.002633 106.448)",
        accent: "oklch(0.701892 0.190933 7.205)",
        chrome: "oklch(0.289762 0.008326 317.716)",
      },
    },
    "night-owl": {
      light: {
        background: "oklch(0.988087 0 0)",
        foreground: "oklch(0.376922 0.033949 286.939)",
        accent: "oklch(0.58187 0.155701 263.151)",
        chrome: "oklch(0.988087 0 0)",
      },
      dark: {
        background: "oklch(0.192825 0.045151 243.971)",
        foreground: "oklch(0.898373 0.019791 260.169)",
        accent: "oklch(0.744093 0.131116 264.279)",
        chrome: "oklch(0.193588 0.029822 243.698)",
      },
    },
    nord: {
      light: {
        background: "oklch(0.951276 0.007445 260.732)",
        foreground: "oklch(0.324374 0.022945 264.182)",
        accent: "oklch(0.594359 0.077246 254.028)",
        chrome: "oklch(0.951276 0.007445 260.732)",
      },
      dark: {
        background: "oklch(0.324374 0.022945 264.182)",
        foreground: "oklch(0.899258 0.016374 262.749)",
        accent: "oklch(0.774643 0.062249 217.469)",
        chrome: "oklch(0.324374 0.022945 264.182)",
      },
    },
    one: {
      light: {
        background: "oklch(0.985104 0 0)",
        foreground: "oklch(0.349645 0.014137 274.503)",
        accent: "oklch(0.601653 0.193021 263.246)",
        chrome: "oklch(0.985104 0 0)",
      },
      dark: {
        background: "oklch(0.292519 0.015665 264.297)",
        foreground: "oklch(0.762093 0.020162 262.987)",
        accent: "oklch(0.730414 0.12128 245.297)",
        chrome: "oklch(0.292519 0.015665 264.297)",
      },
    },
    oxocarbon: {
      light: {
        background: "oklch(0.966768 0.005753 264.532)",
        foreground: "oklch(0.200193 0 0)",
        accent: "oklch(0.556534 0.242992 261.953)",
        chrome: "oklch(0.966768 0.005753 264.532)",
      },
      dark: {
        background: "oklch(0.200193 0 0)",
        foreground: "oklch(0.966768 0.005753 264.532)",
        accent: "oklch(0.736452 0.136045 261.082)",
        chrome: "oklch(0.200193 0 0)",
      },
    },
    palenight: {
      light: {
        background: "oklch(0.985104 0 0)",
        foreground: "oklch(0.483171 0.035554 225.857)",
        accent: "oklch(0.578599 0.246849 288.244)",
        chrome: "oklch(0.985104 0 0)",
      },
      dark: {
        background: "oklch(0.300937 0.03136 274.114)",
        foreground: "oklch(0.827756 0.021476 261.763)",
        accent: "oklch(0.74275 0.134827 311.057)",
        chrome: "oklch(0.300417 0.029591 273.604)",
      },
    },
    peach: {
      light: {
        background: "oklch(0.967717 0.002653 286.35)",
        foreground: "oklch(0.244152 0.007718 274.626)",
        accent: "oklch(0.57847 0.210829 282.211)",
        chrome: "oklch(0.967717 0.002653 286.35)",
      },
      dark: {
        background: "oklch(0.173941 0.004094 285.966)",
        foreground: "oklch(0.928827 0.004022 286.321)",
        accent: "oklch(0.753513 0.138989 232.661)",
        chrome: "oklch(0.173941 0.004094 285.966)",
      },
    },
    poimandres: {
      light: {
        background: "oklch(0.977423 0.004172 236.496)",
        foreground: "oklch(0.236553 0.019787 271.789)",
        accent: "oklch(0.567748 0.102434 175.675)",
        chrome: "oklch(0.976139 0 0)",
      },
      dark: {
        background: "oklch(0.236553 0.019787 271.789)",
        foreground: "oklch(0.949395 0.019614 245.64)",
        accent: "oklch(0.836602 0.12533 176.454)",
        chrome: "oklch(0.236553 0.019787 271.789)",
      },
    },
    "rose-pine": {
      light: {
        background: "oklch(0.969872 0.011322 71.9)",
        foreground: "oklch(0.45974 0.062919 289.556)",
        accent: "oklch(0.617105 0.07377 305.698)",
        chrome: "oklch(0.969872 0.011322 71.9)",
      },
      dark: {
        background: "oklch(0.260352 0.038997 287.73)",
        foreground: "oklch(0.908787 0.02985 289.969)",
        accent: "oklch(0.76512 0.096674 21.919)",
        chrome: "oklch(0.260352 0.038997 287.73)",
      },
    },
    solarized: {
      light: {
        background: "oklch(0.973528 0.026053 90.095)",
        foreground: "oklch(0.473727 0.028808 219.243)",
        accent: "oklch(0.614879 0.139389 244.927)",
        chrome: "oklch(0.973528 0.026053 90.095)",
      },
      dark: {
        background: "oklch(0.267337 0.048612 219.817)",
        foreground: "oklch(0.749645 0.020371 204.803)",
        accent: "oklch(0.574804 0.22291 29.107)",
        chrome: "oklch(0.267337 0.048612 219.817)",
      },
    },
    sunset: {
      light: {
        background: "oklch(0.978217 0.013436 60.575)",
        foreground: "oklch(0.323622 0.050178 34.831)",
        accent: "oklch(0.599896 0.190481 37.88)",
        chrome: "oklch(0.978217 0.013436 60.575)",
      },
      dark: {
        background: "oklch(0.219452 0.024168 316.696)",
        foreground: "oklch(0.928653 0.024196 47.11)",
        accent: "oklch(0.753214 0.155023 41.996)",
        chrome: "oklch(0.219452 0.024168 316.696)",
      },
    },
    synthwave: {
      light: {
        background: "oklch(0.981097 0.01395 318.696)",
        foreground: "oklch(0.320169 0.06349 304.106)",
        accent: "oklch(0.550277 0.222334 344.744)",
        chrome: "oklch(0.981097 0.01395 318.696)",
      },
      dark: {
        background: "oklch(0.267886 0.033318 291.626)",
        foreground: "oklch(0.953463 0.002856 308.427)",
        accent: "oklch(0.769115 0.18891 339.114)",
        chrome: "oklch(0.267335 0.031515 292.22)",
      },
    },
    "tokyo-night": {
      light: {
        background: "oklch(0.913461 0.00684 277.156)",
        foreground: "oklch(0.442502 0.156356 263.923)",
        accent: "oklch(0.599897 0.180377 257.527)",
        chrome: "oklch(0.913461 0.00684 277.156)",
      },
      dark: {
        background: "oklch(0.226288 0.021374 280.487)",
        foreground: "oklch(0.845573 0.06107 274.763)",
        accent: "oklch(0.718977 0.132159 264.202)",
        chrome: "oklch(0.226288 0.021374 280.487)",
      },
    },
    tomorrow: {
      light: {
        background: "oklch(1 0 0)",
        foreground: "oklch(0.419894 0.001631 106.47)",
        accent: "oklch(0.543718 0.109038 255.617)",
        chrome: "oklch(1 0 0)",
      },
      dark: {
        background: "oklch(0.238005 0.004866 248.033)",
        foreground: "oklch(0.829851 0.00429 157.16)",
        accent: "oklch(0.697531 0.055095 244.292)",
        chrome: "oklch(0.238005 0.004866 248.033)",
      },
    },
    vesper: {
      light: {
        background: "oklch(0.98005 0.007361 80.721)",
        foreground: "oklch(0.269421 0.012788 62.057)",
        accent: "oklch(0.576404 0.138425 49.694)",
        chrome: "oklch(0.98005 0.007361 80.721)",
      },
      dark: {
        background: "oklch(0.173042 0 0)",
        foreground: "oklch(0.909201 0.012622 75.361)",
        accent: "oklch(0.86889 0.087746 60.679)",
        chrome: "oklch(0.173042 0 0)",
      },
    },
    zenburn: {
      light: {
        background: "oklch(0.955235 0.015207 90.236)",
        foreground: "oklch(0.367681 0 0)",
        accent: "oklch(0.507572 0.076444 20.073)",
        chrome: "oklch(0.955235 0.015207 90.236)",
      },
      dark: {
        background: "oklch(0.367681 0 0)",
        foreground: "oklch(0.890114 0.021485 106.828)",
        accent: "oklch(0.768939 0.067858 18.744)",
        chrome: "oklch(0.367681 0 0)",
      },
    },
  };

  const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

  // Mirrors themeRotation.ts: the favourite for today's local calendar day, or an override.
  const rotationThemeToday = (storage, modeKey, rotationKey) => {
    if (storage.getItem(modeKey) !== "rotation") return null;
    const rotation = JSON.parse(storage.getItem(rotationKey) ?? "null");
    if (!isRecord(rotation)) return null;
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    const dateKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const override = rotation.override;
    if (isRecord(override) && override.date === dateKey && typeof override.theme === "string") {
      return override.theme;
    }
    const favourites = Array.isArray(rotation.favourites)
      ? rotation.favourites.filter((entry) => typeof entry === "string" && entry !== "")
      : [];
    if (favourites.length === 0) return null;
    const dayNumber = Math.floor(
      Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000,
    );
    return favourites[((dayNumber % favourites.length) + favourites.length) % favourites.length];
  };

  window.__t3ForkBoot = { palettes, themeIds: Object.keys(palettes), rotationThemeToday };
})();
