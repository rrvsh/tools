pragma ComponentBehavior: Bound

// PanelWindow is creatable at runtime despite the Quickshell 0.3.0 qmltypes annotation.
// Mpris.players exposes values at runtime, but UntypedObjectModel omits it from qmltypes.
// qmllint disable uncreatable-type missing-property

import QtQuick
import Quickshell
import Quickshell.Services.Mpris
import Quickshell.Wayland

Scope {
    id: root

    required property var modelData

    property bool powerMenuOpen: false
    property bool musicMenuOpen: false
    readonly property var musicPlayer: Mpris.players.values.find(player => player.dbusName === "org.mpris.MediaPlayer2.mpd") ?? null

    function setMusicMenuOpen(open) {
        musicMenuOpen = open && musicPlayer !== null;
        if (musicMenuOpen)
            powerMenuOpen = false;
    }

    onMusicPlayerChanged: {
        if (root.musicPlayer === null)
            root.setMusicMenuOpen(false);
    }

    SystemClock {
        id: clock

        precision: SystemClock.Minutes
    }

    // This fixed-height surface owns the background and workspace reservation.
    // Interactive chrome and popups use separate overlay surfaces so opening a
    // menu cannot change the usable height of application windows.
    PanelWindow {
        screen: root.modelData
        implicitHeight: 25
        color: "#000000"
        exclusiveZone: 25
        focusable: false
        WlrLayershell.layer: WlrLayer.Top
        WlrLayershell.namespace: "nemesis-shell-background"

        anchors {
            top: true
            left: true
            right: true
        }

        Rectangle {
            height: 1
            color: "#333333"
            anchors {
                bottom: parent.bottom
                left: parent.left
                right: parent.right
            }
        }
    }

    PanelWindow {
        id: chromeWindow

        screen: root.modelData
        implicitHeight: 25
        color: "transparent"
        exclusionMode: ExclusionMode.Ignore
        focusable: false
        mask: Region {
            Region {
                item: nowPlaying
            }
            Region {
                item: currentTime
            }
            Region {
                item: menuButton
            }
        }
        WlrLayershell.layer: WlrLayer.Overlay
        WlrLayershell.namespace: "nemesis-shell-chrome"

        anchors {
            top: true
            left: true
            right: true
        }

        Text {
            id: currentTime

            anchors {
                verticalCenter: parent.verticalCenter
                left: parent.left
                leftMargin: 8
            }
            text: Qt.formatDateTime(clock.date, "HH:mm")
            color: "#bbbbbb"
            font.family: "Cozette1x"
            renderType: Text.NativeRendering
            font.pixelSize: 12
            font.weight: Font.Normal
        }

        Item {
            id: menuButton

            implicitWidth: menuGlyph.implicitWidth + 16
            implicitHeight: parent.height
            anchors {
                top: parent.top
                right: parent.right
            }

            Text {
                id: menuGlyph

                anchors.centerIn: parent
                text: "☰"
                color: root.powerMenuOpen ? "#ffa560" : menuMouse.containsMouse ? "#ffffff" : "#bbbbbb"
                font.family: "Cozette1x"
                renderType: Text.NativeRendering
                font.pixelSize: 12
                font.weight: Font.Normal
            }

            MouseArea {
                id: menuMouse

                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                    root.powerMenuOpen = !root.powerMenuOpen;
                    if (root.powerMenuOpen)
                        root.setMusicMenuOpen(false);
                }
            }
        }

        Text {
            id: nowPlaying

            visible: root.musicPlayer !== null
            width: Math.min(implicitWidth, chromeWindow.width / 3)
            anchors {
                verticalCenter: parent.verticalCenter
                right: menuButton.left
                rightMargin: 8
            }
            text: {
                const artist = root.musicPlayer?.trackArtist ?? "";
                const title = root.musicPlayer?.trackTitle ?? "";
                if (title.length === 0)
                    return "Music";
                return artist.length > 0 ? `${artist} — ${title}` : title;
            }
            color: root.musicMenuOpen ? "#ffa560" : musicMouse.containsMouse ? "#ffffff" : "#bbbbbb"
            elide: Text.ElideRight
            font.family: "Cozette1x"
            renderType: Text.NativeRendering
            font.pixelSize: 12
            font.weight: Font.Normal

            MouseArea {
                id: musicMouse

                anchors.fill: parent
                acceptedButtons: Qt.LeftButton | Qt.MiddleButton
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: mouse => {
                    if (mouse.button === Qt.MiddleButton)
                        root.musicPlayer?.togglePlaying();
                    else
                        root.setMusicMenuOpen(!root.musicMenuOpen);
                }
            }
        }

        MusicPopup {
            player: root.musicPlayer
            parentWindow: chromeWindow
            relativeX: nowPlaying.x
            relativeY: chromeWindow.height + 4
            visible: root.musicMenuOpen
            onDismissRequested: root.setMusicMenuOpen(false)
        }
    }

    PopupWindow {
        id: powerMenu

        implicitWidth: powerMenuLabel.implicitWidth + 16
        implicitHeight: powerMenuLabel.implicitHeight + 12
        color: "transparent"
        grabFocus: true
        parentWindow: chromeWindow
        relativeX: chromeWindow.width - width
        relativeY: chromeWindow.height + 4
        visible: root.powerMenuOpen
        onClosed: root.powerMenuOpen = false

        Shortcut {
            sequence: "Escape"
            enabled: powerMenu.visible
            onActivated: root.powerMenuOpen = false
        }

        Rectangle {
            anchors.fill: parent
            radius: 0
            color: "#000000"
            border.color: "#4f4f4f"
            border.width: 1

            Text {
                id: powerMenuLabel

                anchors.centerIn: parent
                text: "Reboot to Windows 11"
                color: powerAction.containsMouse ? "#ffa560" : "#bbbbbb"
                font.family: "Cozette1x"
                renderType: Text.NativeRendering
                font.pixelSize: 12
                font.weight: Font.Normal
            }

            MouseArea {
                id: powerAction

                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                    root.powerMenuOpen = false;
                    Quickshell.execDetached(["@rebootToWindows@"]);
                }
            }
        }
    }
}
