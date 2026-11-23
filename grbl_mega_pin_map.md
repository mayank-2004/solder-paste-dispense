# GRBL Mega 2560 Pin Definitions

Based on your `cpu_map.h` file, here are the official hardware pin configurations for your app's features. 

> **Important Note:** The GRBL-Mega file actually contains **two** different pin maps. The standard default map (`CPU_MAP_2560_INITIAL`) and a layout specifically for RAMPS 1.4 shields (`CPU_MAP_2560_RAMPS_BOARD`). I have included both below depending on how you are wiring your Mega 2560!

---

## 1. Standard Mega Configuration (Default)
*(This is used if you are wiring everything directly to the naked Arduino Mega board).*

### Dispensing & Features
| Feature Name / App Command | G-Code | Arduino Mega 2560 Pin |
| :--- | :--- | :--- |
| **Glue Dispenser (Spindle Enable)** | `M3` / `M5` | **Digital Pin 6** |
| **Glue Dispenser (Variable / PWM)** | `M3 S...` | **Digital Pin 7** |
| **Flux Dispenser (Coolant Flood)** | `M8` / `M9` | **Digital Pin 8** |
| **Mist Coolant (Optional extra)** | `M7` / `M9` | **Digital Pin 9** |
| **Payload & Flux Sensors (Probe)** | `<Idle|Pn:P>` | **Analog Pin 15 (A15)** |

### Motion (Motors & Limits)
| Axis | Step Pin | Direction Pin | Limit Switch Pin |
| :--- | :--- | :--- | :--- |
| **X-Axis** | Digital Pin 24 | Digital Pin 30 | Digital Pin 10 |
| **Y-Axis** | Digital Pin 25 | Digital Pin 31 | Digital Pin 11 |
| **Z-Axis** | Digital Pin 26 | Digital Pin 32 | Digital Pin 12 |

*(Note: All Limit Switches and the Probe pin must be connected between the specified pin and Ground).*

---

## 2. RAMPS 1.4 Shield Configuration
*(If you uncomment `#define CPU_MAP_2560_RAMPS_BOARD` in your `config.h`, use these pins which match the 3D printer RAMPS shield).*

### Dispensing & Features
| Feature Name / App Command | G-Code | RAMPS 1.4 Pin |
| :--- | :--- | :--- |
| **Glue Dispenser (Spindle PWM)** | `M3 S...` | **Digital Pin 8** *(12v output)* |
| **Flux Dispenser (Coolant Flood)**| `M8` / `M9` | **Digital Pin 10** *(12v output)*|
| **Payload & Flux Sensors (Probe)**| `<Idle|Pn:P>` | **Analog Pin 15 (A15)** |

### Motion (Motors & Limits)
| Axis | Step Pin | Direction Pin | Limit Switch Pin |
| :--- | :--- | :--- | :--- |
| **X-Axis** | Pin A0 | Pin A1 | Pin D3 (Min) / D2 (Max) |
| **Y-Axis** | Pin A6 | Pin A7 | Pin D14 (Min) / D15 (Max) |
| **Z-Axis** | Pin D46 | Pin D48 | Pin D18 (Min) / D19 (Max) |


---

## 3. Complete Physical Wiring Guide (Bare Arduino Mega)

If you are using external industrial stepper drivers (like the TB6600, DM542, or similar) and standard 5V Relay Modules, here is exactly how to wire every single pin to the Arduino Mega 2560 (using the default configuration).

### 3.1 Stepper Motor Drivers
These drivers use optical isolators. The easiest and most standard way to wire them to an Arduino is using the **Common-Cathode** method (wiring all the - minus pins to Ground).

**Step 1: The Grounds (Minus Pins)**
On *every* stepper driver (X, Y, and Z), take a wire and connect:
* PUL- (or STEP-)
* DIR-
* ENA-
Wire all three of these together, and plug them into any **GND** pin on the Arduino Mega.

**Step 2: The Signals (Plus Pins)**
Connect the + (Plus) pins directly to the Mega digital pins:

| Driver Pin | X-Axis Driver | Y-Axis Driver | Z-Axis Driver |
| :--- | :--- | :--- | :--- |
| **PUL+ (Step)** | Mega Digital Pin 24 | Mega Digital Pin 25 | Mega Digital Pin 26 |
| **DIR+ (Direction)** | Mega Digital Pin 30 | Mega Digital Pin 31 | Mega Digital Pin 32 |
| **ENA+ (Enable)** | Mega Digital Pin 13 | Mega Digital Pin 13 | Mega Digital Pin 13 |

*(Note: All three drivers share the exact same Enable pin, D13, which turns them on/off together).*

### 3.2 Relays (Glue and Flux Dispensing)
You are using 5V Relay Modules to trigger the 983A dispenser (Glue) and the Compressor Solenoid (Flux). 
Standard relay modules have 3 pins on the input side: VCC, GND, and IN.

**Glue Dispenser Relay (983A Machine)**
* VCC -> Arduino 5V
* GND -> Arduino GND
* IN -> **Mega Digital Pin 6** (Spindle Enable)
* *Output side:* Wire the two wires from your 983A's foot pedal port into the COM and NO (Normally Open) terminals of the relay.

**Flux Dispenser Relay (Compressor Valve)**
* VCC -> Arduino 5V
* GND -> Arduino GND
* IN -> **Mega Digital Pin 8** (Coolant Flood)
* *Output side:* Wire the power line for your compressor solenoid through the COM and NO terminals of the relay.

### 3.3 Limit Switches & Probes
GRBL uses "Internal Pull-up Resistors", which makes wiring switches incredibly easy. You do not need external resistors.

For every switch (X-Limit, Y-Limit, Z-Limit, and your Payload/Flux Float Sensors):
1. Connect one side of the switch to **GND**.
2. Connect the other side of the switch to the signal pin:
   * **X-Limit Switch:** Mega Digital Pin 10
   * **Y-Limit Switch:** Mega Digital Pin 11
   * **Z-Limit Switch:** Mega Digital Pin 12
   * **Sensors (Probe):** Mega Analog Pin 15 (A15)

When the switch is pressed, it shorts the pin to Ground, and GRBL instantly detects the trigger!
