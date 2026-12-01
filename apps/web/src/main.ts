import { Component } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { SalesComponent } from './app/sales.component';

@Component({
  selector: 'nexa-root',
  imports: [SalesComponent],
  template: '<nexa-sales />',
})
class App {}

void bootstrapApplication(App);
