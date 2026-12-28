package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"github.com/40huo/pipa/src/app/client"
	appui "github.com/40huo/pipa/src/app/ui"
)

func defaultOutboxPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	return filepath.Join(dir, "pipa-v2", "outbox.json")
}

func main() {
	endpoint := os.Getenv("PIPA_ENDPOINT")
	if endpoint == "" {
		endpoint = "http://127.0.0.1:7421"
	}
	token := os.Getenv("PIPA_TOKEN")

	tr := client.NewHTTPTransport(endpoint, token, client.HTTPTransportOptions{
		OutboxPath: defaultOutboxPath(),
	})
	store := client.NewStore(tr)
	app := appui.NewApp(store)

	mygo.App.SetLocale("zh-Hans")
	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:                "pipa v2",
			Width:                1280,
			Height:               820,
			MinWidth:             960,
			MinHeight:            600,
			TitleBarStyle:        mygo.TitleBarHidden,
			TrafficLightPosition: &mygo.Point{X: 12, Y: 12},
			Vibrancy:             mygo.VibrancySidebar,
			BackgroundColor:      "light-dark(#f8f8f8, #000000)",
			Content:              ui.View(app.Root),
		})
		app.SetWindow(win)
		win.OnClosed(func() {
			store.Close()
		})

		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			store.Bootstrap(ctx)
		}()
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
